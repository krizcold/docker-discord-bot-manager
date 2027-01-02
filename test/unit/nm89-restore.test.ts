import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm89-restore-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, storeRows: '', storeFails: false, storeReads: [] as string[][], storeCode: 0, onStoreRead: null as null | (() => void), execs: [] as Array<{ cmd: string; args: string[]; opts: unknown }> };
});

vi.mock('child_process', async (importOriginal) => {
  const base = await (await import('./nm31-run')).childProcessMock(await importOriginal(), require('fs')) as any;
  const fakes = await import('./restore-fake');
  const { EventEmitter } = require('events') as typeof import('events');
  const { PassThrough } = require('stream') as typeof import('stream');
  const toc = fakes.withTocFake(base.spawn);
  const storeRead = (args: string[]) => {
    h.storeReads.push([...args]);
    h.onStoreRead?.();
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.resume();
    child.kill = () => true;
    setTimeout(() => {
      child.stdout.end(h.storeFails ? '' : h.storeRows);
      child.stderr.end(h.storeFails ? 'pg_restore: error: could not read from input file' : '');
      setTimeout(() => child.emit('close', h.storeCode || (h.storeFails ? 1 : 0)), 2);
    }, 2);
    return child;
  };
  const spawn = (cmd: string, args: string[], opts?: any) => {
    if (cmd === 'docker' && args.includes('pg_restore') && args.includes('-t') && args[args.indexOf('-t') + 1] === 'meta') return storeRead(args);
    // The restore's own dbm_meta transaction comes after the drop; the Off order's calls are nm31-run's.
    if (fakes.isMetaTx(args) && !fakes.claimDb.dropSeen) return base.spawn(cmd, args, opts);
    return toc(cmd, args, opts);
  };
  const answered = fakes.withRestoreFakes(base.execFile);
  const execFile = (cmd: string, args: string[], opts: any, cb: any) => {
    h.execs.push({ cmd, args, opts });
    return answered(cmd, args, opts, cb);
  };
  const wrap = { ...base, execFile, spawn };
  return { ...wrap, default: { ...base.default, execFile: wrap.execFile, spawn } };
});
vi.mock('fs', async (importOriginal) => (await import('./nm31-run')).fsMock(await importOriginal()));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const { run } = await import('./nm31-run');
  return {
    ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
    volumeState: (name: string) => run.volumes[name] ?? 'absent',
    listBotContainersAsync: async () => [],
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as fleetReplication from '../../src/instance/fleetReplication';
import * as dbLogin from '../../src/instance/dbLogin';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { claimFleetBackupBusy, isFleetBackupBusy, releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import * as maintenance from '../../src/instance/maintenance';
import { deleteKept, keepKept, keptDate, KEPT_TEXT, KEPT_TIMING, keptTools, putBack } from '../../src/instance/keptData';
import { damageTiming, noStartCause, prepareNewDatabase, readDamage, setAsideOffer } from '../../src/instance/setAside';
import { StoreIdReader } from '../../src/instance/storeIdentity';
import { findAppCapabilities } from '../../src/config/appCapabilities';
import { docker, resetDocker } from './nm2-docker';
import { clearRegistry, dumpsDir, seedBot, stored } from './nm2-harness';
import { resetRun, run } from './nm31-run';
import { answerDatabase, app, composePathOf, CONTAINER, dataDirOf, db, patchRegistry, resetSeed, seedMain, SMDB } from './nm31-seed';
import { claimDb, resetClaimDb, writeDumpMeta } from './restore-fake';
import { fenceOwners } from './fence-fake';
import { breakAtLookup, breakRegistry, fault, mendRegistry, reason } from './nm165-registry';
import { WHOLE } from './whole-input';

const FILE = 'daily-2026-12-20T04-00-00-000Z.dump';
const PANIC = 'PANIC:  could not locate a valid checkpoint record';
const MARKER = () => path.join(dataDirOf('a'), '.backend.json');
const marker = () => JSON.parse(fs.readFileSync(MARKER(), 'utf-8'));
const metaRows = (id: string | null, lineage?: string[]) =>
  `--\n-- PostgreSQL database dump\n--\nCOPY smdb_data.meta (key, value) FROM stdin;\nschema_version\t12\n${id === null ? '' : `store_id\t"${id}"\n`}${lineage ? `store_lineage\t${JSON.stringify(lineage)}\n` : ''}\\.\n`;
const restore = (choices?: { setAside?: boolean; otherStore?: boolean }): Promise<any> => (fleetBackup.restoreFleetBackup as any)('a', FILE, choices);

let oldVolume = '';
let logText = '';
let exit = '1|false|';
let restarts = 3;
let replaying = false;
let damaged = false;
const composeVolume = () => YAML.parse(fs.readFileSync(composePathOf('a'), 'utf-8')).volumes['fleet-postgres-data'].name;
const onDamaged = () => damaged && composeVolume() === oldVolume;
const dumpFiles = () => Object.fromEntries(fs.readdirSync(dumpsDir()).filter(f => f.startsWith('daily-')).map(f => [f, fs.readFileSync(path.join(dumpsDir(), f), 'utf-8')]));
const deleting = () => docker.calls.filter(a => /volume rm|rm -f|down -v/.test(a.join(' ')));

beforeEach(async () => {
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => {});
  resetDocker();
  resetRun();
  resetClaimDb();
  fenceOwners.clear();
  clearRegistry();
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.rmSync(path.join(h.dir, 'backups'), { recursive: true, force: true });
  resetSeed();
  damaged = false;
  restarts = 3;
  replaying = false;
  damageTiming.gapMs = 1;
  logText = `LOG:  starting PostgreSQL 16.4\n${PANIC}\nLOG:  database system is shut down\n`;
  exit = '1|false|';
  Object.assign(h, { storeRows: metaRows('store-a'), storeFails: false, storeReads: [], storeCode: 0, onStoreRead: null });
  await seedMain();
  answerDatabase();
  db.login = { ok: true, login: { inRecovery: false, canLogin: false, sessions: 0 } };
  vi.spyOn(dbLogin, 'readBotLogin').mockImplementation(async () => (onDamaged() ? { ok: false, error: 'the container is restarting' } as any : db.login));
  vi.spyOn(dbLogin, 'blockBotLogin').mockImplementation(async () => { db.login = { ok: true, login: { inRecovery: false, canLogin: false, sessions: 0 } }; return { ok: true } as any; });
  vi.spyOn(dbLogin, 'endBotSessions').mockResolvedValue({ ok: true });
  vi.spyOn(containerManager, 'runningInstanceContainers').mockResolvedValue([]);
  oldVolume = stored().fleetDb.volume;
  run.holderToBase = true;
  run.volumes[oldVolume] = 'exists';
  docker.running[CONTAINER] = true;
  docker.overrides.unshift(
    { match: a => a[0] === 'inspect' && a.join(' ').includes('.State.Restarting'), answer: () => ({ ok: true, stdout: onDamaged() && docker.running[CONTAINER] ? `true ${!replaying}\n` : `${docker.running[CONTAINER] === true} false\n` }) },
    { match: a => a[0] === 'inspect' && a.join(' ').includes('.RestartCount'), answer: () => ({ ok: true, stdout: `${restarts}|${exit}\n` }) },
    { match: a => a[0] === 'inspect' && a.join(' ').includes('.State.ExitCode'), answer: () => ({ ok: true, stdout: `${exit}\n` }) },
    { match: a => a[0] === 'logs', answer: () => ({ ok: true, stderr: logText }) },
    { match: a => a.join(' ').includes('FROM pg_database WHERE datname'), answer: { ok: true, stdout: '1\n' } },
  );
  fs.mkdirSync(dumpsDir(), { recursive: true });
  fs.writeFileSync(path.join(dumpsDir(), FILE), 'dump');
  writeDumpMeta(dumpsDir(), FILE);
  docker.calls.length = 0;
  h.execs.length = 0;
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

/** The registry without what every restore under the lock leaves: its outcome, and the passwords encrypted anew at each save. */
const recordsIn = (text: string): any => {
  const { instances } = JSON.parse(text, (_key, value) => (typeof value === 'string' && value.startsWith('v2:') ? 'encrypted' : value));
  return Object.fromEntries(Object.entries<any>(instances).map(([id, { lastWork: _work, failedWork: _failed, ...rest }]) => [id, rest]));
};
/** The save that records the volume under Kept data, behind those of the restore's chain. */
const setsAside = (from: string, to: string) => to.endsWith('instances.json') && fs.readFileSync(from, 'utf-8').includes('"keptSets"');

describe('NM89 H7: a restore over a database that cannot start', () => {
  beforeEach(() => { damaged = true; });

  const notReady = (why: string) => `The volume ${oldVolume} was set aside and is unchanged under Kept data, but the new database is not ready: ${why}. No backup was changed and nothing was restored. Restore a dump again to go on, or put the kept data back; until then Running is refused`;
  const upFails = () => { run.execOverrides.push({ match: c => / up -d/.test(c), answer: { ok: false, stderr: 'no space left on device' } }); };
  const secondComposeWriteFails = () => {
    let writes = 0;
    run.beforeRename = (_f, to) => { if (to.endsWith('docker-compose.yml') && ++writes === 2) throw new Error('ENOSPC: no space left on device'); };
  };

  it('asks before it sets the volume aside, and changes nothing until then', async () => {
    const before = fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8');
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.confirm?.kind).toBe('set-aside');
    expect(r.confirm.text).toContain(oldVolume);
    expect(r.confirm.text).toContain(FILE);
    expect(r.confirm.text).toContain('could not locate a valid checkpoint record');
    expect(r.confirm.text).toContain('Kept data');
    expect(recordsIn(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8'))).toEqual(recordsIn(before));
    expect(stored().lastWork).toMatchObject({ kind: 'restore', outcome: 'bad', text: expect.stringContaining('the manager has a question first') });
    expect(composeVolume()).toBe(oldVolume);
    expect(docker.calls.filter(a => a[0] === 'stop' || (a[0] === 'sh' && / up /.test(a[1])))).toEqual([]);
  });

  it('reads the restart count and the log with docker, each with a time limit and room for a long answer', async () => {
    expect(await readDamage({ containerName: CONTAINER, volume: oldVolume })).toEqual({ damaged: true, reason: PANIC });
    const opts = { timeout: 30_000, maxBuffer: 4_194_304 };
    expect(h.execs.filter(c => c.args[0] === 'logs' || c.args.join(' ').includes('.RestartCount'))).toEqual([
      { cmd: 'docker', args: ['inspect', '-f', '{{.RestartCount}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.State.Error}}', CONTAINER], opts },
      { cmd: 'docker', args: ['logs', '--tail', '2000', CONTAINER], opts },
    ]);
  });

  it('a session refused for a missing role after the error does not hide the damage', async () => {
    logText = `LOG:  starting PostgreSQL 16.4\n${PANIC}\nFATAL:  role "root" does not exist\n`;
    const r = await restore();
    expect(r.confirm?.kind).toBe('set-aside');
    expect(r.confirm.text).toContain('could not locate a valid checkpoint record');
  });

  it('after the yes: keeps the old volume with its record, makes a new database and restores the dump into it', async () => {
    const oldDb = stored().fleetDb;
    const dumps = dumpFiles();
    claimDb.tables = 'f|f|f|f|f';
    const r = await restore({ setAside: true });
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    const now = stored();
    expect(now.keptSets).toHaveLength(1);
    expect(now.keptSets[0]).toMatchObject({ by: 'restore', folder: null, db: { containerName: oldDb.containerName, user: oldDb.user, db: oldDb.db, volume: oldVolume } });
    expect(now.fleetDb.volume).not.toBe(oldVolume);
    expect(composeVolume()).toBe(now.fleetDb.volume);
    expect(now.fleetRestoreError).toBeUndefined();
    expect(now.maintenance).toMatchObject({ state: 'off', settled: true });
    expect(claimDb.dropSeen).toBe(true);
    expect(r.warning).toContain(oldVolume);
    expect(dumpFiles()).toEqual(dumps);
    expect(deleting()).toEqual([]);
  });

  it('a new database that does not start: says where it stopped, refuses Running, and the next restore goes on', async () => {
    let fail = true;
    run.execOverrides.push({ match: c => fail && / up -d/.test(c), answer: { ok: false, stderr: 'no space left on device' } });
    const r = await restore({ setAside: true });
    expect(r.success).toBe(false);
    expect(r.error).toContain('no space left on device');
    expect(r.error).toContain(oldVolume);
    expect(r.error).toContain('Kept data');
    expect(r.error).toBe(notReady('it did not start (Error: no space left on device)'));
    expect(claimDb.dropSeen).toBe(false);
    const mid = stored();
    expect(mid.fleetRestoreError.text).toBe(`The database could not start, so its volume ${oldVolume} was set aside under Kept data, and a new database that holds none of the bot's data takes its place until ${FILE} is restored; restore a dump before choosing Running, or put the kept data back`);
    expect(mid.keptSets[0].db.volume).toBe(oldVolume);
    expect(mid.fleetRestoreError).toMatchObject({ file: FILE, doubt: true });
    expect(fleetBackup.dismissShownRestoreNotice('a', mid.fleetRestoreError.at).error).toMatch(/holds none of the bot's data/);
    fail = false;
    claimDb.tables = 'f|f|f|f|f';
    const again = await restore();
    expect(again.error).toBeUndefined();
    expect(again.success).toBe(true);
    expect(stored().keptSets).toHaveLength(1);
    expect(stored().fleetRestoreError).toBeUndefined();
    expect(deleting()).toEqual([]);
  });

  it('the notice of a set-aside is not dismissed, and Put back is offered while a kept folder stands beside the kept database', async () => {
    upFails();
    await restore({ setAside: true });
    patchRegistry('a', { keptSets: [...stored().keptSets, { id: 'x', keptAt: 'x', by: 'new-start', folder: '/x' }] });
    const { at } = stored().fleetRestoreError;
    expect(fleetBackup.dismissShownRestoreNotice('a', at)).toEqual({
      dismissed: false,
      error: "This notice stays until a dump is restored, because the new database holds none of the bot's data: restore a dump, or put the kept data back",
    });
    expect(stored().fleetRestoreError.at).toBe(at);
  });

  describe('Put back after a set-aside whose new database did not start, with the Off not confirmed', () => {
    let reason = '';
    beforeEach(async () => {
      patchRegistry('a', { maintenance: { ...stored().maintenance, settled: false, lastError: 'the database did not start' } });
      run.execOverrides.push({ match: c => / up -d/.test(c), answer: { ok: false, stderr: 'no space left on device' } });
      reason = (await restore({ setAside: true })).error;
      expect(reason).toContain('put the kept data back');
      run.volumes[stored().fleetDb.volume] = 'exists';
    });
    const expectBack = (r: any, made: string) => {
      expect(r.error).toBeUndefined();
      expect(r.success).toBe(true);
      expect(stored().fleetDb.volume).toBe(oldVolume);
      expect(composeVolume()).toBe(oldVolume);
      expect(stored().fleetRestoreError).toBeUndefined();
      expect(stored().keptOp).toBeUndefined();
      expect(stored().keptSets.map((s: any) => s.db.volume)).toEqual([made]);
      expect(deleting()).toEqual([]);
    };

    it('goes through', async () => {
      const made = stored().fleetDb.volume;
      expectBack(await putBack('a', stored().keptSets[0].id), made);
    });

    it('goes through while the new, empty database runs', async () => {
      const made = stored().fleetDb.volume;
      docker.running[CONTAINER] = true;
      expectBack(await putBack('a', stored().keptSets[0].id), made);
    });

    it('goes on after it stopped past the swap', async () => {
      const made = stored().fleetDb.volume;
      const set = stored().keptSets[0].id;
      let writes = 0;
      run.beforeRename = (_f, to) => { if (to.endsWith('docker-compose.yml') && ++writes === 2) throw new Error('ENOSPC: no space left on device'); };
      expect(await putBack('a', set)).toMatchObject({ success: false, open: true });
      run.beforeRename = null;
      expect(stored().fleetDb.volume).toBe(oldVolume);
      expectBack(await putBack('a', set), made);
    });

    it('goes on past the swap while the database runs, beside another kept set', async () => {
      const set = stored().keptSets[0].id;
      let writes = 0;
      run.beforeRename = (_f, to) => { if (to.endsWith('docker-compose.yml') && ++writes === 2) throw new Error('ENOSPC: no space left on device'); };
      expect(await putBack('a', set)).toMatchObject({ success: false, open: true });
      run.beforeRename = null;
      damaged = false;
      run.execOverrides.length = 0;
      docker.running[CONTAINER] = true;
      patchRegistry('a', { keptSets: [...stored().keptSets, { id: '2026-11-01T00-00-00-000Z', keptAt: '2026-11-01T00:00:00.000Z', by: 'new-start', folder: '/x' }] });
      const r: any = await putBack('a', set);
      expect(r.error).toBeUndefined();
      expect(r.success).toBe(true);
      expect(stored().fleetDb.volume).toBe(oldVolume);
      expect(stored().keptOp).toBeUndefined();
    });

    it('a reverse after it stopped past the swap returns the set as one whose database cannot start', async () => {
      const set = stored().keptSets[0].id;
      let writes = 0;
      run.beforeRename = (_f, to) => { if (to.endsWith('docker-compose.yml') && ++writes === 2) throw new Error('ENOSPC: no space left on device'); };
      expect(await putBack('a', set)).toMatchObject({ success: false, open: true });
      run.beforeRename = null;
      expect(stored().fleetDb.volume).toBe(oldVolume);
      expect(stored().keptSets.map((s: any) => s.by)).toEqual(['put-back']);
      damaged = false;
      run.execOverrides.length = 0;
      const r: any = await putBack('a', set, { reverse: true });
      expect(r.error).toBeUndefined();
      expect(stored().fleetDb.volume).not.toBe(oldVolume);
      expect(stored().keptSets).toMatchObject([{ id: set, by: 'restore', db: { volume: oldVolume } }]);
      expect(containerManager.keptDeleteRefusal('a')).toContain(`docker volume rm ${oldVolume}`);
    });

    it('still needs the bot stopped', async () => {
      app.a = true;
      expect((await putBack('a', stored().keptSets[0].id)).success).toBe(false);
      expect(stored().fleetDb.volume).not.toBe(oldVolume);
    });
  });

  it('a write fence left on the new database does not stop the next restore', async () => {
    patchRegistry('a', { fleetDb: { ...stored().fleetDb, switchNotice: { generation: 5, machine: 'm', since: null, state: 'not-owed' } } });
    claimDb.fail = 'toc';
    expect((await restore({ setAside: true })).success).toBe(false);
    claimDb.fail = null;
    const answered = run.psql!;
    run.psql = c => (/INSERT INTO smdb_manager\.generation/.test(c.input) && !c.args.join(' ').includes('default_transaction_read_only=off')
      ? { code: 1, stderr: 'ERROR:  cannot execute CREATE TABLE in a read-only transaction' } : answered(c));
    claimDb.tables = 'f|f|f|f|f';
    const r = await restore();
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
  });

  it('the compose names no database while the registry changes from the old volume to the new one', async () => {
    let seen: any;
    run.beforeRename = (_f, to) => {
      if (to.endsWith('instances.json') && !seen && docker.calls.some(a => a[0] === 'stop')) seen = YAML.parse(fs.readFileSync(composePathOf('a'), 'utf-8'));
    };
    run.execOverrides.push({ match: c => / up -d/.test(c), answer: { ok: false, stderr: 'no' } });
    await restore({ setAside: true });
    run.beforeRename = null;
    expect(Object.values(seen.services).some((s: any) => s.container_name === CONTAINER)).toBe(false);
  });

  it('a compose that cannot be changed leaves the old volume in use', async () => {
    run.beforeRename = (_f, to) => { if (to.endsWith('docker-compose.yml')) throw new Error('EACCES: permission denied'); };
    const r = await restore({ setAside: true });
    run.beforeRename = null;
    expect(r.error).toContain('EACCES');
    expect(stored().fleetDb.volume).toBe(oldVolume);
    expect(stored().keptSets).toBeUndefined();
    expect(composeVolume()).toBe(oldVolume);
  });

  it('keeps the compose service name the database container was made under', async () => {
    const file = composePathOf('a');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(/\bfleet-postgres(?=:\n)/g, 'fleet-postgres-replica'));
    docker.overrides.unshift({ match: a => a.join(' ').includes('com.docker.compose.service'), answer: { ok: true, stdout: 'fleet-postgres-replica\n' } });
    run.execOverrides.push({ match: c => / up -d/.test(c), answer: { ok: false, stderr: 'no' } });
    await restore({ setAside: true });
    expect(composeVolume()).toBe(stored().fleetDb.volume);
    const services = YAML.parse(fs.readFileSync(file, 'utf-8')).services;
    expect(Object.keys(services).find(k => services[k].container_name === CONTAINER)).toBe('fleet-postgres-replica');
  });

  it('the notice says the new database is empty from the fence on', async () => {
    const seen: any[] = [];
    docker.overrides.unshift({
      match: (a) => { if (a.join(' ').includes('ALTER SYSTEM SET default_transaction_read_only')) seen.push(stored().fleetRestoreError); return false; },
      answer: { ok: true },
    });
    claimDb.tables = 'f|f|f|f|f';
    expect((await restore({ setAside: true })).success).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toMatchObject({ aside: true, asWas: { kept: oldVolume } });
  });

  it('the new database starts at the last main generation the manager recorded, and with TLS when the Database URL asks for it', async () => {
    patchRegistry('a', { fleetDb: { ...stored().fleetDb, switchNotice: { generation: 5, machine: 'm', since: null, state: 'not-owed' } } });
    const url = envManager.getEnvVars('a').DATA_BACKEND_URL;
    envManager.setEnvVars('a', { DATA_BACKEND_URL: `${url}?sslmode=no-verify` });
    const tls = vi.spyOn(fleetReplication, 'ensureLocalTls').mockResolvedValueOnce({ why: 'no openssl', off: true });
    const r = await restore({ setAside: true });
    expect(r.error).toContain('no openssl');
    tls.mockResolvedValue(null);
    claimDb.tables = 'f|f|f|f|f';
    expect((await restore()).success).toBe(true);
    expect(run.psqlCalls.some(c => c.login === 'dbm_meta' && /INSERT INTO smdb_manager\.generation[^;]*, 5, now\(\)\)/.test(c.input))).toBe(true);
  });

  it('a registry that cannot be saved leaves the old volume in use', async () => {
    const compose = fs.readFileSync(composePathOf('a'), 'utf-8');
    run.beforeRename = (from, to) => { if (setsAside(from, to)) throw new Error('ENOSPC: no space left on device'); };
    const r = await restore({ setAside: true });
    run.beforeRename = null;
    expect(r.success).toBe(false);
    expect(r.error).toContain('The volume could not be recorded under Kept data');
    expect(r.error).toContain('ENOSPC');
    expect(r.error).not.toContain('written back');
    expect(stored().fleetDb.volume).toBe(oldVolume);
    expect(stored().keptSets).toBeUndefined();
    expect(fs.readFileSync(composePathOf('a'), 'utf-8')).toBe(compose);
  });

  it('a registry that cannot be saved and a compose that cannot be put back are both told', async () => {
    let writes = 0;
    run.beforeRename = (from, to) => {
      if (setsAside(from, to)) throw new Error('ENOSPC: no space left on device');
      if (to.endsWith('docker-compose.yml') && ++writes === 2) throw new Error('EACCES: permission denied');
    };
    const r = await restore({ setAside: true });
    run.beforeRename = null;
    expect(r.error).toBe("The volume could not be recorded under Kept data (ENOSPC: no space left on device; the database's service could not be written back into the deployed compose either (EACCES: permission denied), and an Update of the bot writes it again), so it was not set aside and the bot's records name it as before; its database container was stopped");
    expect(stored().fleetDb.volume).toBe(oldVolume);
    expect(stored().keptSets).toBeUndefined();
  });

  describe('the registry changed before the volume is recorded under Kept data', () => {
    const registryFile = () => path.join(h.dir, 'instances.json');
    const at = '2026-12-20T06:00:00.000Z';
    const newBuild = () => vi.fn((s: any): any => ({
      set: { id: 's', keptAt: at, by: 'restore', folder: null, db: s.fleetDb },
      fleetDb: { ...s.fleetDb, volume: 'v-new' },
      notice: { file: FILE, text: 't', at, doubt: true, aside: true },
    }));

    it('a registry that cannot be read is named, not called a missing bot', () => {
      const build = newBuild();
      fs.writeFileSync(registryFile(), '{"instances": {"a": ');
      expect(() => containerManager.setFleetDbAside('a', oldVolume, build)).toThrow('The instance registry (instances.json) cannot be read');
      expect(build).not.toHaveBeenCalled();
    });

    it('a bot that is gone is named as that', () => {
      const build = newBuild();
      expect(() => containerManager.setFleetDbAside('nobody', oldVolume, build)).toThrow(/^the bot is no longer in the registry$/);
      expect(build).not.toHaveBeenCalled();
    });

    it('a volume the bot no longer uses is not set aside', () => {
      const before = fs.readFileSync(registryFile(), 'utf-8');
      expect(() => containerManager.setFleetDbAside('a', 'v-other', newBuild())).toThrow(/^the bot no longer uses the volume v-other$/);
      expect(fs.readFileSync(registryFile(), 'utf-8')).toBe(before);
      expect(composeVolume()).toBe(oldVolume);
    });
  });

  it.each([
    ['the disk is full', () => { logText = 'FATAL:  could not write lock file "postmaster.pid": No space left on device\n'; }, /disk is full/],
    ['the container ran out of memory', () => { exit = '137|true|'; }, /memory/],
    ['Docker could not start it', () => { exit = '128|false|port is already allocated'; }, /port is already allocated/],
    ['the server had no memory to give it', () => { logText = 'FATAL:  could not map anonymous shared memory: Cannot allocate memory\n'; }, /too little memory/],
    ['it ran out of memory', () => { logText = 'FATAL:  out of memory\n'; }, /too little memory/],
    ['it may not read its files', () => { logText = 'FATAL:  could not open file "global/pg_control": Permission denied\n'; }, /permission/],
    ['the disk is read-only', () => { logText = 'PANIC:  could not open file "pg_wal/000000010000000000000001": Read-only file system\n'; }, /only be read/],
    ['too many files are open', () => { logText = 'PANIC:  could not open file "pg_wal/000000010000000000000001": Too many open files in system\n'; }, /too many files open/],
    ['the image is of another version', () => { logText = 'FATAL:  database files are incompatible with server\n'; }, /another version/],
    ['a setting is wrong', () => { logText = 'FATAL:  configuration file "/var/lib/postgresql/data/postgresql.conf" contains errors\n'; }, /does not say that its data is damaged/],
    ['a start left its lock file', () => { logText = 'FATAL:  lock file "postmaster.pid" is empty\n'; }, /does not say that its data is damaged/],
    ['the log names no database error', () => { logText = 'LOG:  database system is shut down\n'; }, /names no error/],
  ])('no offer when %s', async (_name, setup, why) => {
    setup();
    for (const choices of [undefined, { setAside: true }]) {
      const r = await restore(choices);
      expect(r.success).toBe(false);
      expect(r.confirm).toBeUndefined();
      expect(r.error).toMatch(why);
      expect(stored().fleetDb.volume).toBe(oldVolume);
    }
  });

  it.each([
    'FATAL:  could not open file "base/16384/2619": No such file or directory',
    'FATAL:  could not open directory "pg_wal": No such file or directory',
    'FATAL:  invalid page in block 3 of relation base/16384/2619',
    'FATAL:  incorrect checksum in control file',
    'initdb: error: directory "/var/lib/postgresql/data" exists but is not empty',
  ])('offers on: %s', async (line) => {
    logText = `${line}\n`;
    expect((await restore()).confirm?.kind).toBe('set-aside');
  });

  const cycle = 'LOG:  starting PostgreSQL 16.4\nLOG:  redo starts at 0/1000\n';
  it('offers on a database that runs a while before each end', async () => {
    replaying = true;
    exit = '0|false|';
    logText = `LOG:  database system is ready to accept connections\n${cycle}${PANIC}\n${cycle}${PANIC}\n${cycle}`;
    expect((await restore()).confirm?.kind).toBe('set-aside');
    claimDb.tables = 'f|f|f|f|f';
    expect((await restore({ setAside: true })).success).toBe(true);
    expect(stored().keptSets[0].db.volume).toBe(oldVolume);
  });

  it.each([
    ['ended once and starts again', () => { logText = `${cycle}${PANIC}\n${cycle}`; }],
    ['ended while it was in use, then once at a start', () => { logText = `LOG:  database system is ready to accept connections\n${PANIC}\n${cycle}${PANIC}\n${cycle}`; }],
    ['accepted connections after the errors', () => { logText = `${cycle}${PANIC}\n${cycle}${PANIC}\n${cycle}LOG:  database system is ready to accept connections\n`; }],
    ['was not started again by Docker', () => { restarts = 0; logText = `${cycle}${PANIC}\n${cycle}${PANIC}\n${cycle}`; }],
  ])('no offer on a running database that %s', async (_name, setup) => {
    replaying = true;
    setup();
    const r = await restore({ setAside: true });
    expect(r.success).toBe(false);
    expect(r.confirm).toBeUndefined();
    expect(r.error).toBe(`The manager can't confirm that the volume ${oldVolume} is damaged, so it was not set aside. Its container runs; after a power cut a database can take minutes to accept connections, so wait a few minutes and try again; nothing was changed`);
    expect(stored().fleetDb.volume).toBe(oldVolume);
  });

  const readNow = () => readDamage({ containerName: CONTAINER, volume: oldVolume });
  const readsOfDocker = () => h.execs.filter(c => c.args.join(' ').includes('.RestartCount')).length;

  it('white space at the end of a log line is not in the reason', async () => {
    logText = `LOG:  starting PostgreSQL 16.4\n${PANIC} \r\n`;
    expect(await readNow()).toEqual({ damaged: true, reason: PANIC });
  });

  it('a full disk is named when the start wrote other lines beside it', async () => {
    logText = 'LOG:  starting PostgreSQL 16.4\nPANIC:  could not write to file "pg_wal/xlogtemp.29": No space left on device\n';
    expect(await readNow()).toEqual({ damaged: false, why: 'The disk is full; free space on it, then try again' });
  });

  it.each([
    ['has text before the restart count', 'x3|1|false|'],
    ['has a second line', '3|128|false|first line\nsecond line'],
  ])('an answer of docker that %s proves nothing', async (_name, answer) => {
    docker.overrides.unshift({ match: a => a[0] === 'inspect' && a.join(' ').includes('.RestartCount'), answer: { ok: true, stdout: `${answer}\n` } });
    expect(await readNow()).toEqual({ damaged: false });
  });

  it('offers after twelve restarts too', async () => {
    restarts = 12;
    expect((await restore()).confirm?.kind).toBe('set-aside');
  });

  it('a database that runs at the first read is read again, and its end is seen', async () => {
    let states = 0;
    docker.overrides.unshift({ match: a => a[0] === 'inspect' && a.join(' ').includes('.State.Restarting'), answer: () => ({ ok: true, stdout: `true ${++states > 1}\n` }) });
    expect(await readNow()).toEqual({ damaged: true, reason: PANIC });
    expect(readsOfDocker()).toBe(2);
  });

  it('a database that goes on running is read ten times', async () => {
    replaying = true;
    logText = 'LOG:  starting PostgreSQL 16.4\n';
    await readNow();
    expect(readsOfDocker()).toBe(10);
  });

  it('a running database whose log holds two failed starts is read once', async () => {
    replaying = true;
    logText = `${cycle}${PANIC}\n${cycle}${PANIC}\n${cycle}`;
    expect(await readNow()).toEqual({ damaged: true, reason: PANIC });
    expect(readsOfDocker()).toBe(1);
  });

  it('claims nothing when docker does not say how the container is', async () => {
    docker.overrides.unshift({ match: a => a[0] === 'inspect' && a.join(' ').includes('.State.Restarting'), answer: { ok: false, stderr: 'Cannot connect to the Docker daemon' } });
    expect(await readNow()).toEqual({ damaged: false });
  });

  it('an old error in the log proves nothing after a clean stop', async () => {
    exit = '0|false|';
    expect(await readNow()).toEqual({ damaged: false });
  });

  it.each(['absent', 'unknown'] as const)('claims nothing about a volume that docker reports as %s', async (state) => {
    run.volumes[oldVolume] = state;
    expect(await readNow()).toEqual({ damaged: false });
  });

  it('the time stamp in front of the error is not in the reason', async () => {
    logText = `LOG:  starting PostgreSQL 16.4\n2026-12-20 04:00:05.123 UTC [1] ${PANIC}\n`;
    expect(await readNow()).toEqual({ damaged: true, reason: PANIC });
  });

  it('a log line with a carriage return inside is given whole', async () => {
    logText = `LOG:  starting PostgreSQL 16.4\nstartup\rcheck ${PANIC}\n`;
    expect(await readNow()).toEqual({ damaged: true, reason: `startup\rcheck ${PANIC}` });
  });

  it('the reason has 300 characters at most', async () => {
    const line = `${PANIC} ${'x'.repeat(400)}`;
    logText = `LOG:  starting PostgreSQL 16.4\n${line}\n`;
    expect(await readNow()).toEqual({ damaged: true, reason: line.slice(0, 300) });
  });

  describe('the cause an Off order names (NM103)', () => {
    const cause = (to: 'off' | 'maintenance' = 'off', wait = true) => noStartCause({ containerName: CONTAINER, volume: oldVolume }, to, wait);
    const START = 'LOG:  starting PostgreSQL 16.4\n';
    const lead = 'the database does not start. ';

    it.each([
      ['damaged data', `${START}${PANIC}\n`, '1|false|', `Its log says: ${PANIC}. Restore a backup on the Database screen`],
      ['an error that is not of its data', `${START}FATAL:  could not load library "x.so"\n`, '1|false|', 'Its log says: FATAL:  could not load library "x.so". Correct that, then choose Off again'],
      ['a full disk', `${START}PANIC:  could not write to file "pg_wal/xlogtemp.29": No space left on device\n`, '1|false|', 'The disk is full; free space on it, then choose Off again'],
      ['a container docker cannot start', `${START}${PANIC}\n`, '128|false|OCI runtime create failed', 'Docker could not start its container (OCI runtime create failed). Correct that, then choose Off again'],
      ['too little memory', START, '137|true|', 'The server ran out of memory for it; free memory, then choose Off again'],
      ['a log without an error', START, '139|false|', `Its container ends at every start, and its log names no error of the database. Choose Off again to start it, then look in the log of the container ${CONTAINER} for what ends it`],
    ])('names %s', async (_name, log, ended, text) => {
      logText = log;
      exit = ended;
      expect(await cause()).toBe(lead + text);
      expect(await cause('maintenance')).toBe(lead + text.replace(/([Cc])hoose Off again/, '$1hoose Maintenance again'));
    });

    it('names nothing after one end', async () => {
      restarts = 1;
      expect(await cause()).toBeNull();
      restarts = 2;
      expect(await cause()).toContain(PANIC);
    });

    it('names nothing after a clean stop, nor for a stopped container whose log holds no error', async () => {
      docker.running[CONTAINER] = false;
      exit = '0|false|';
      expect(await cause()).toBeNull();
      exit = '137|false|';
      logText = `${START}LOG:  database system is ready to accept connections\n`;
      expect(await cause()).toBeNull();
    });

    it('names nothing when docker does not say how the container is', async () => {
      docker.overrides.unshift({ match: a => a[0] === 'inspect' && a.join(' ').includes('.State.Restarting'), answer: { ok: false, stderr: 'Cannot connect to the Docker daemon' } });
      expect(await cause()).toBeNull();
    });

    it('a database that runs and has not restarted is read once', async () => {
      replaying = true;
      restarts = 0;
      expect(await cause()).toBe('runs');
      expect(readsOfDocker()).toBe(1);
    });

    it('a database that runs after restarts is read again, and its end is seen', async () => {
      let states = 0;
      docker.overrides.unshift({ match: a => a[0] === 'inspect' && a.join(' ').includes('.State.Restarting'), answer: () => ({ ok: true, stdout: `true ${++states > 1}\n` }) });
      expect(await cause()).toContain(PANIC);
    });

    const underWay = (error: string) => `the database did not answer. An earlier start ended with: ${error}. When the manager last read its log, a new start was under way, which can take minutes. If the database does not come up, choose Off again`;
    it.each([
      ['damaged data', PANIC],
      ['a full disk', 'PANIC:  could not write to file "pg_wal/xlogtemp.29": No space left on device'],
    ])('a start still under way after two that ended with %s is told as under way, with that error as an earlier one', async (_name, error) => {
      replaying = true;
      logText = `${cycle}${error}\n${cycle}2026-12-20 04:00:05.123 UTC [1] ${error}\n${cycle}`;
      expect(await cause()).toBe(underWay(error));
      expect(readsOfDocker()).toBe(10);
      expect(await cause('maintenance')).toBe(underWay(error).replace('choose Off again', 'choose Maintenance again'));
    });

    it('the error told of an earlier start is the line that names the full disk, not the last line of that start', async () => {
      const full = 'PANIC:  could not write to file "pg_wal/xlogtemp.29": No space left on device';
      const ended = `${cycle}${full}\nLOG:  database system is shut down\n`;
      replaying = true;
      logText = `${ended}${ended}${cycle}`;
      expect(await cause('off', false)).toBe(underWay(full));
    });

    it('without the wait a start under way is read once (NM148)', async () => {
      replaying = true;
      logText = `${cycle}${PANIC}\n${cycle}${PANIC}\n${cycle}`;
      expect(await cause('off', false)).toBe(underWay(PANIC));
      expect(readsOfDocker()).toBe(1);
    });

    it('a start under way that ends with the error during the wait is named as one that does not start', async () => {
      replaying = true;
      docker.overrides.unshift({ match: a => a[0] === 'logs', answer: () => ({ ok: true, stdout: `${cycle}${PANIC}\n${cycle}${PANIC}\n${cycle}${readsOfDocker() > 2 ? `${PANIC}\n` : ''}` }) });
      expect(await cause()).toBe(`${lead}Its log says: ${PANIC}. Restore a backup on the Database screen`);
      expect(readsOfDocker()).toBe(3);
    });

    it('a container between two starts is not told as a start under way', async () => {
      logText = `${cycle}${PANIC}\n${cycle}${PANIC}\n${cycle}`;
      expect(await cause()).toContain(`${lead}Its log says: ${PANIC}`);
    });
  });

  const RETIRING = '2026-12-20T03:00:00.000Z';
  it.each([
    ['an Update of the bot did not finish', () => patchRegistry('a', { lane: { op: 'update', id: 'u1', wasRunning: false, startedAt: '2026-12-20T03:00:00.000Z', interrupted: true } }), 'Its update did not finish; finish it first; nothing was changed'],
    ['the removal of its database did not finish', () => patchRegistry('a', { fleetDb: { ...stored().fleetDb, retiringAt: RETIRING } }), `${containerManager.unfinishedRetireRefusal(RETIRING)}; nothing was changed`],
    ['docker does not say whether the bot runs', () => { app.a = null; }, 'Docker did not say whether the bot is running; nothing was changed; try again in a moment'],
  ])('no set-aside when %s', async (_name, setup, why) => {
    setup();
    const r = await restore();
    expect(r.confirm).toBeUndefined();
    expect(r.error).toBe(`The database keeps restarting, so nothing was restored. The database ends with this error at every start: ${PANIC}. ${why}`);
    expect((await restore({ setAside: true })).error).toBe(why);
    expect(stored().fleetDb.volume).toBe(oldVolume);
    expect(stored().keptSets).toBeUndefined();
  });

  it('no set-aside when the Database URL names another database', async () => {
    envManager.setEnvVars('a', { DATA_BACKEND_URL: envManager.getEnvVars('a').DATA_BACKEND_URL.replace(CONTAINER, 'other-postgres') });
    expect((await restore({ setAside: true })).error).toBe(KEPT_TEXT.aUrlOther('other-postgres', CONTAINER));
    expect(stored().fleetDb.volume).toBe(oldVolume);
    expect(stored().keptSets).toBeUndefined();
  });

  it('the question says what happens to the volume, the new database and the backups, also when a step fails', async () => {
    expect((await restore()).confirm.text).toBe(`The database cannot start; its log says: ${PANIC}. The restore can go on in a new database. Its volume ${oldVolume} is then set aside unchanged and listed under Kept data; nothing is deleted. `
      + `A new empty database with the same login is made on a new volume, and ${FILE} is restored into it. What the bot saved after that backup was taken will not be in the new database. `
      + 'If a step fails, the volume set aside and the backups stay as they are, and this screen says where it stopped.');
  });

  it('a notice that names no volume: the answer speaks of the volume of the earlier database', async () => {
    patchRegistry('a', { fleetRestoreError: { file: FILE, text: 't', at: '2026-12-20T05:00:00.000Z', doubt: true, aside: true } });
    upFails();
    expect((await restore()).error).toBe('The volume of the earlier database was set aside and is unchanged under Kept data, but the new database is not ready: it did not start (Error: no space left on device). No backup was changed and nothing was restored. Restore a dump again to go on; until then Running is refused');
  });

  it('a bot with no database record is refused before anything is set aside', async () => {
    expect(await prepareNewDatabase('none', FILE, true, 'restore')).toBe('No fleet database record; nothing was changed');
  });

  it('no set-aside after a clean stop, and the refusal adds no reason', async () => {
    exit = '0|false|';
    expect((await restore({ setAside: true })).error).toBe(`The manager can't confirm that the volume ${oldVolume} is damaged, so it was not set aside; nothing was changed`);
    expect(stored().fleetDb.volume).toBe(oldVolume);
  });

  it.each([
    ['exists already', 'exists', (v: string) => `The volume ${v} already exists, so that name is taken; nothing was changed; try again`],
    ['is one docker says nothing about', 'unknown', (v: string) => `Docker did not say whether the volume ${v} exists; nothing was changed; try again`],
  ] as const)('no set-aside when the volume for the new database %s', async (_name, state, text) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-20T06:00:00.000Z'));
    const made = 'bota-fleet-postgres-data-2026-12-20T06-00-00-000Z';
    run.volumes[made] = state;
    expect((await restore({ setAside: true })).error).toBe(text(made));
    expect(stored().fleetDb.volume).toBe(oldVolume);
    expect(stored().keptSets).toBeUndefined();
    expect(docker.calls.filter(a => a[0] === 'stop')).toEqual([]);
  });

  it('a database container that does not stop keeps its volume', async () => {
    docker.overrides.unshift({ match: a => a[0] === 'stop', answer: { ok: true } });
    expect((await restore({ setAside: true })).error).toBe(`The database container did not stop (${CONTAINER} still runs), so its volume was not set aside`);
    expect(stored().fleetDb.volume).toBe(oldVolume);
    expect(stored().keptSets).toBeUndefined();
  });

  it('forgets the roles of the stopped database although the new one cannot be written into the compose', async () => {
    secondComposeWriteFails();
    const forget = vi.spyOn(dbLogin, 'forgetManagerRole');
    await restore({ setAside: true });
    run.beforeRename = null;
    expect(forget.mock.calls).toEqual([[CONTAINER]]);
  });

  it('the new database keeps the pinned image of the old one', async () => {
    const image = `postgres:16-alpine@sha256:${'a'.repeat(64)}`;
    patchRegistry('a', { fleetDb: { ...stored().fleetDb, image } });
    secondComposeWriteFails();
    await restore({ setAside: true });
    run.beforeRename = null;
    expect(stored().fleetDb.volume).not.toBe(oldVolume);
    expect(stored().fleetDb.image).toBe(image);
  });

  it('the notice of the set-aside takes the place of an earlier one that could not be saved', async () => {
    damaged = false;
    claimDb.fail = 'ensure';
    run.beforeRename = (_f, to) => { if (claimDb.recreateArgs && to.endsWith('instances.json')) throw new Error('ENOSPC: no space left on device'); };
    expect((await restore()).success).toBe(false);
    run.beforeRename = null;
    expect(fleetBackup.getFleetRestoreError('a')).toContain('this notice is not saved');
    claimDb.fail = null;
    claimDb.dropSeen = false;
    damaged = true;
    docker.running[CONTAINER] = true;
    upFails();
    await restore({ setAside: true });
    expect(stored().fleetRestoreError.aside).toBe(true);
    expect(fleetBackup.getFleetRestoreError('a')).toBe(stored().fleetRestoreError.text);
  });

  it('the log names the volume set aside and its set', async () => {
    upFails();
    await restore({ setAside: true });
    expect(vi.mocked(console.log)).toHaveBeenCalledWith(`[KeptData] Bot a: the volume ${oldVolume} of a database that cannot start was set aside (set ${stored().keptSets[0].id})`);
  });

  it('a database record that is gone after the set-aside stops the restore', async () => {
    patchRegistry('a', { fleetDb: undefined, fleetRestoreError: { file: FILE, text: 't', at: '2026-12-20T05:00:00.000Z', doubt: true, aside: true, asWas: { dump: null, file: FILE, kept: oldVolume } } });
    expect(await prepareNewDatabase('a', FILE, false, 'restore')).toContain('the new database is not ready: the bot no longer has a database record. ');
  });

  it('a compose that cannot be given the new database: says so and starts nothing', async () => {
    secondComposeWriteFails();
    const r = await restore({ setAside: true });
    run.beforeRename = null;
    expect(r.error).toBe(notReady('its service could not be written into the deployed compose (ENOSPC: no space left on device)'));
    expect(run.execCalls.filter(c => / up /.test(c))).toEqual([]);
  });

  it('a restore that goes on after the set-aside forgets the roles again', async () => {
    upFails();
    await restore({ setAside: true });
    const forget = vi.spyOn(dbLogin, 'forgetManagerRole');
    await restore();
    expect(forget.mock.calls).toEqual([[CONTAINER]]);
  });

  it('a new database made on another volume is not started', async () => {
    run.mounts[CONTAINER] = { out: 'volume other\n' };
    const r = await restore({ setAside: true });
    expect(r.error).toBe(notReady(KEPT_TEXT.nUpMount(['volume other'], stored().fleetDb.volume) + KEPT_TEXT.nUpIdle(CONTAINER, true)));
    expect(run.execCalls.filter(c => / up -d/.test(c))).toEqual([]);
  });

  it('a new database found on another volume after its start is stopped, and the answer says that this run started it', async () => {
    run.mounts[CONTAINER] = [null, { out: 'volume other\n' }];
    run.execOverrides.push({ match: c => / up -d/.test(c), answer: { ok: true } });
    const r = await restore({ setAside: true });
    expect(r.error).toBe(notReady(KEPT_TEXT.nUpMount(['volume other'], stored().fleetDb.volume) + KEPT_TEXT.nUpStopped(CONTAINER, true, true)));
  });

  it('a database that ran already on another volume is stopped, and the answer does not say that this run started it', async () => {
    upFails();
    await restore({ setAside: true });
    run.execOverrides.length = 0;
    docker.running[CONTAINER] = true;
    run.mounts[CONTAINER] = { out: 'volume other\n' };
    const r = await restore();
    expect(r.error).toBe(notReady(KEPT_TEXT.nUpMount(['volume other'], stored().fleetDb.volume) + KEPT_TEXT.nUpStopped(CONTAINER, false, true)));
  });

  const lastGeneration = (generation: number) => patchRegistry('a', { fleetDb: { ...stored().fleetDb, switchNotice: { generation, machine: 'm', since: null, state: 'not-owed' } } });
  const raisesGeneration = (input: string) => /INSERT INTO smdb_manager\.generation AS g/.test(input);

  it.each([
    ['the roles of the new database cannot be set up', () => { db.roles = { ok: false, cls: 'other', error: 'the role smdb is not a plain login' }; },
      'its roles could not be set up (the role smdb is not a plain login)'],
    ['the new database is a live copy in recovery', () => { db.roles = { ok: false, cls: 'in-recovery' }; },
      'its roles could not be set up (the database is a live copy in recovery)'],
    ['the checksums of the new database cannot be read', () => { db.checksums = { ok: false, stderr: 'psql: error: connection to server on socket failed' }; },
      "the manager can't confirm that it has data checksums on (psql: error: connection to server on socket failed)"],
    ['the new database has no checksums', () => { db.checksums = { ok: true, stdout: 'off\n' }; },
      'it does not have data checksums on, so it was not made from an empty volume by this restore'],
    ['the last generation cannot be written into the new database', () => {
      lastGeneration(5);
      const answered = run.psql!;
      run.psql = c => (raisesGeneration(c.input) ? { code: 1, stderr: 'ERROR:  permission denied for schema smdb_manager' } : answered(c));
    }, 'its generation could not be raised to the last one recorded (ERROR:  permission denied for schema smdb_manager)'],
    ['the login of the bot cannot be blocked in the new database', () => { vi.mocked(dbLogin.blockBotLogin).mockResolvedValueOnce({ ok: false, cls: 'other', error: 'permission denied' } as any); },
      "the bot's Off is not confirmed on it (The bot is stopped, but Off is not confirmed: the database login could not be blocked (permission denied), so any other process of this bot can still log in to the database. Choose Off again to retry.)"],
    ['a step on the new database throws', () => { vi.mocked(fleetReplication.provisionManagedRoles).mockRejectedValue(new Error('the connection was cut')); },
      'an unexpected error (the connection was cut)'],
  ] as Array<[string, () => void, string]>)('stops before the drop and says why when %s', async (_name, setup, why) => {
    setup();
    expect((await restore({ setAside: true })).error).toBe(notReady(why));
    expect(claimDb.dropSeen).toBe(false);
  });

  it('a last generation of 1 is not written into the new database', async () => {
    lastGeneration(1);
    claimDb.fail = 'toc';
    expect((await restore({ setAside: true })).error).toContain('could not be read');
    expect(run.psqlCalls.filter(c => c.login === 'dbm_meta' && raisesGeneration(c.input))).toEqual([]);
  });

  it('a restore that goes on after the set-aside stops when docker does not say whether the bot runs', async () => {
    upFails();
    await restore({ setAside: true });
    run.execOverrides.length = 0;
    app.a = null;
    expect((await restore()).error).toBe(notReady("the bot's Off could not be confirmed on it (Docker did not say whether the bot is running, so nothing was changed; retry in a moment)"));
    expect(claimDb.dropSeen).toBe(false);
  });

  it('without the yes nothing is set aside', async () => {
    expect(await prepareNewDatabase('a', FILE, false, 'restore')).toBeNull();
    expect(stored().fleetDb.volume).toBe(oldVolume);
    expect(stored().keptSets).toBeUndefined();
    expect(docker.calls.filter(a => a[0] === 'stop')).toEqual([]);
  });

  const standsAside = (text: string) => {
    expect(text).not.toMatch(/nothing was changed/i);
    expect(text).toContain(oldVolume);
    expect(text).toContain('Kept data');
    expect(text).toMatch(/new database holds none of the bot's data/);
  };

  it('an unreadable dump after the switch: the answer says what was switched, now and at the next try', async () => {
    claimDb.fail = 'toc';
    for (const choices of [{ setAside: true }, undefined]) {
      const r = await restore(choices);
      expect(r.success).toBe(false);
      expect(r.error).toContain('could not be read');
      standsAside(r.error);
      expect(stored().fleetRestoreError).toMatchObject({ aside: true });
      expect(stored().fleetDb.volume).not.toBe(oldVolume);
    }
    claimDb.fail = null;
    claimDb.tables = 'f|f|f|f|f';
    expect((await restore()).success).toBe(true);
  });

  it('a refusal past the fence says it too', async () => {
    claimDb.fail = 'gen';
    const r = await restore({ setAside: true });
    expect(r.success).toBe(false);
    standsAside(r.error);
    expect(stored().fleetRestoreError).toMatchObject({ aside: true });
  });

  it('a dump of another store after the switch: the question and its cancel say what was switched', async () => {
    fs.writeFileSync(MARKER(), JSON.stringify({ live: 'postgres', storeId: 'store-mine' }));
    h.storeRows = metaRows('store-other');
    const r = await restore({ setAside: true });
    expect(r.confirm?.kind).toBe('other-store');
    for (const text of [r.error, r.confirm.text, r.confirm.cancelled]) standsAside(text);
    claimDb.tables = 'f|f|f|f|f';
    expect((await restore({ setAside: true, otherStore: true })).success).toBe(true);
    expect(stored().keptSets).toHaveLength(1);
  });

  const asideOf = (volume: string) => `The volume ${volume} was set aside unchanged under Kept data, and the new database holds none of the bot's data: restore a dump into it before choosing Running, or put the kept data back`;

  it('a refusal after the set-aside says why and what was switched, and nothing else', async () => {
    fs.writeFileSync(MARKER(), JSON.stringify({ live: 'postgres', storeId: 'store-mine' }));
    h.storeRows = metaRows('store-other');
    expect((await restore({ setAside: true })).error).toBe(`The dump ${FILE} was not restored: it holds another store than the one this bot's data folder records. ${asideOf(oldVolume)}`);
  });

  it('is refused after the yes while a backup runs, and sets nothing aside', async () => {
    expect(claimFleetBackupBusy('a')).toBe(true);
    try {
      expect(await restore({ setAside: true })).toMatchObject({ success: false, error: 'A backup operation is already in progress' });
      expect(isFleetBackupBusy('a')).toBe(true);
      expect(stored().fleetDb.volume).toBe(oldVolume);
      expect(stored().keptSets).toBeUndefined();
    } finally {
      releaseFleetBackupBusy('a');
    }
  });

  it('holds the backup slot while the volume is set aside and the new database is brought up', async () => {
    const atStop: boolean[] = [];
    const atUp: boolean[] = [];
    docker.overrides.unshift({ match: (a) => { if (a[0] === 'stop') atStop.push(isFleetBackupBusy('a')); return false; }, answer: { ok: true } });
    run.execOverrides.push({ match: (c) => { if (/ up -d/.test(c)) atUp.push(isFleetBackupBusy('a')); return false; }, answer: { ok: true } });
    upFails();
    expect((await restore({ setAside: true })).success).toBe(false);
    expect([...new Set(atStop)]).toEqual([true]);
    expect([...new Set(atUp)]).toEqual([true]);
    expect(isFleetBackupBusy('a')).toBe(false);
  });

  it('a new database that keeps restarting is not offered for a second set-aside', async () => {
    const first = oldVolume;
    const order = maintenance.runOrderInOp;
    vi.spyOn(maintenance, 'runOrderInOp').mockImplementation(async (...a) => {
      const r = await order(...a);
      oldVolume = stored().fleetDb.volume;
      run.volumes[oldVolume] = 'exists';
      return r;
    });
    const r = await restore({ setAside: true });
    expect(oldVolume).not.toBe(first);
    expect(r.success).toBe(false);
    expect(r.confirm).toBeUndefined();
    expect(r.error).toBe(`The database keeps restarting, so nothing was restored. ${asideOf(first)}`);
    expect(stored().keptSets).toHaveLength(1);
  });

  it('the answer beside the question says why nothing was restored and that nothing was changed', async () => {
    const r = await restore();
    expect(r.confirm?.kind).toBe('set-aside');
    expect(r.error).toBe('The database keeps restarting, so nothing was restored. Nothing was changed');
  });

  it('NM179: beside the question of a restore that started the container itself, the answer says that it was not stopped', async () => {
    const LEFT = 'Its container, which the manager started for this, was not stopped';
    const start = vi.spyOn(containerManager, 'startFleetDbSidecar');
    docker.running[CONTAINER] = false;
    start.mockImplementationOnce(async () => { docker.running[CONTAINER] = true; return { success: false, error: containerManager.DB_START_LATE }; });
    const late = await restore();
    expect(late.confirm?.kind).toBe('set-aside');
    expect(late.error).toBe(`Could not start the database for the restore: ${containerManager.DB_START_LATE}. ${LEFT}`);
    docker.running[CONTAINER] = false;
    start.mockImplementationOnce(async () => { docker.running[CONTAINER] = true; return { success: true }; });
    const loops = await restore();
    expect(loops.confirm?.kind).toBe('set-aside');
    expect(loops.error).toBe(`The database keeps restarting, so nothing was restored. ${LEFT}`);
    docker.running[CONTAINER] = false;
    start.mockImplementationOnce(async () => ({ success: false, error: 'compose up failed' }));
    expect((await restore()).error).toBe('Could not start the database for the restore: compose up failed. Nothing was changed');
  });

  it('a Start is no longer refused while the question is prepared', async () => {
    const holds: unknown[] = [];
    docker.overrides.unshift({ match: (a) => { if (a[0] === 'logs') holds.push(containerManager.databaseHoldRefusal('a', 'Start')); return false; }, answer: { ok: true } });
    expect((await restore()).confirm?.kind).toBe('set-aside');
    expect(holds).toEqual([null]);
  });

  it('a secret in the question about a dump of another store and in its cancel is replaced', async () => {
    envManager.setEnvVars('a', { API_TOKEN: oldVolume });
    fs.writeFileSync(MARKER(), JSON.stringify({ live: 'postgres', storeId: 'store-mine' }));
    h.storeRows = metaRows('store-other');
    const { confirm } = await restore({ setAside: true });
    const aside = "The volume *** was set aside unchanged under Kept data, and the new database holds none of the bot's data: restore a dump into it before choosing Running, or put the kept data back";
    expect(confirm.kind).toBe('other-store');
    expect(confirm.text).toContain(`${aside}. The dump ${FILE} comes from another install of the bot`);
    expect(confirm.text).not.toContain(oldVolume);
    expect(confirm.cancelled).toBe(`Cancelled: nothing was restored. ${aside}.`);
  });

  it('after a restore that failed past the drop: the notice and the next warning name the dump taken before it, and the volume as the partial one', async () => {
    damaged = false;
    claimDb.fail = 'ensure';
    expect((await restore()).success).toBe(false);
    const first = stored().fleetRestoreError.asWas;
    expect(first).toEqual({ dump: expect.stringMatching(/^pre-restore-/), file: FILE });
    claimDb.fail = null;
    claimDb.dropSeen = false;
    damaged = true;
    docker.running[CONTAINER] = true;
    let up = false;
    run.execOverrides.push({ match: c => !up && / up -d/.test(c), answer: { ok: false, stderr: 'no space left on device' } });
    const NEXT = 'daily-2026-12-19T04-00-00-000Z.dump';
    fs.writeFileSync(path.join(dumpsDir(), NEXT), 'dump');
    writeDumpMeta(dumpsDir(), NEXT);
    const go = (choices?: { setAside?: boolean }): Promise<any> => (fleetBackup.restoreFleetBackup as any)('a', NEXT, choices);
    expect((await go({ setAside: true })).error).toContain('no space left on device');
    expect(stored().fleetRestoreError).toMatchObject({ file: NEXT, doubt: true, aside: true });
    expect(stored().fleetRestoreError.asWas).toEqual({ dump: first.dump, file: FILE, kept: oldVolume });
    expect(stored().keptSets[0].restoreNotice.asWas).toEqual(first);
    up = true;
    claimDb.tables = 'f|f|f|f|f';
    const r = await go();
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    expect(r.warning).toContain(`the pre-restore dump ${first.dump} holds the database as it was before the restore of ${FILE}`);
    expect(r.warning).toContain(`the volume ${oldVolume} under Kept data holds the partial database that restore left`);
    expect(r.warning).not.toContain(`${oldVolume} under Kept data holds the database as it was`);
  });

  describe('a set-aside after a restore that did not finish keeps what that restore recorded', () => {
    const NEXT = 'daily-2026-12-19T04-00-00-000Z.dump';
    const next = (choices?: { setAside?: boolean }): Promise<any> => (fleetBackup.restoreFleetBackup as any)('a', NEXT, choices);
    let up = false;
    beforeEach(() => {
      up = true;
      run.execOverrides.push({ match: c => !up && / up -d/.test(c), answer: { ok: false, stderr: 'no space left on device' } });
      fs.writeFileSync(path.join(dumpsDir(), NEXT), 'dump');
      writeDumpMeta(dumpsDir(), NEXT);
    });
    const failAtDrop = async (choices?: { setAside?: boolean }) => {
      claimDb.fail = 'ensure';
      expect((await restore(choices)).success).toBe(false);
      expect(stored().fleetRestoreError.text).toContain('could not recreate the database');
      claimDb.fail = null;
      claimDb.dropSeen = false;
    };
    /** The database in use now does not start either; its volume is set aside, and the new database does not come up yet. */
    const setAsideNow = async () => {
      oldVolume = stored().fleetDb.volume;
      run.volumes[oldVolume] = 'exists';
      damaged = true;
      docker.running[CONTAINER] = true;
      up = false;
      const r = await next({ setAside: true });
      expect(r.error).toContain('no space left on device');
      expect(r.error).toContain(oldVolume);
      up = true;
      const set = stored().keptSets.at(-1);
      expect(set).toMatchObject({ by: 'restore', db: { volume: oldVolume } });
      expect(stored().fleetRestoreError).toMatchObject({ file: NEXT, doubt: true, aside: true });
      return { answer: r.error as string, set };
    };
    const finish = async (): Promise<string> => {
      claimDb.tables = 'f|f|f|f|f';
      const r = await next();
      expect(r.error).toBeUndefined();
      expect(r.success).toBe(true);
      expect(stored().fleetRestoreError).toBeUndefined();
      return r.warning;
    };

    it('an earlier kept volume stays the database as it was', async () => {
      const real = oldVolume;
      patchRegistry('a', { fleetDb: { ...stored().fleetDb, switchNotice: { generation: 5, machine: 'm', since: null, state: 'not-owed' } } });
      await failAtDrop({ setAside: true });
      const first = stored().fleetRestoreError.asWas;
      expect(first).toEqual({ dump: null, file: FILE, kept: real });
      const { answer, set } = await setAsideNow();
      expect(oldVolume).not.toBe(real);
      expect(stored().fleetRestoreError.asWas).toEqual({ ...first, partial: oldVolume });
      expect(set.restoreNotice.asWas).toEqual(first);
      expect(stored().keptSets.map((s: any) => s.db.volume)).toEqual([real, oldVolume]);
      const says = [`the volume ${real} under Kept data holds the database as it was before the restore of ${FILE}`, `volume ${oldVolume}`];
      for (const text of [answer, stored().fleetRestoreError.text]) for (const part of says) expect(text).toContain(part);
      expect(stored().fleetRestoreError.text).toContain(`. The volume ${oldVolume} holds what a restore that did not finish left: ${says[0]}`);
      claimDb.fail = 'toc';
      const refused = (await next()).error;
      standsAside(refused);
      expect(refused).toContain(says[0]);
      claimDb.fail = null;
      run.psqlCalls.length = 0;
      const warning = await finish();
      expect(warning).toContain(says[0]);
      expect(warning).toContain(`the volume ${oldVolume} under Kept data holds what a restore that did not finish left`);
      expect(warning).not.toContain(`${oldVolume} under Kept data holds the database as it was`);
      expect(run.psqlCalls.some(c => c.login === 'dbm_meta' && /INSERT INTO smdb_manager\.generation[^;]*, 5, now\(\)\)/.test(c.input))).toBe(true);
      expect(deleting()).toEqual([]);
    });

    it('an earlier dump stays the database as it was through a second set-aside', async () => {
      damaged = false;
      await failAtDrop();
      const { dump } = stored().fleetRestoreError.asWas;
      const firstVolume = stored().fleetDb.volume;
      await setAsideNow();
      damaged = false;
      claimDb.fail = 'ensure';
      expect((await next()).success).toBe(false);
      claimDb.fail = null;
      claimDb.dropSeen = false;
      const { answer } = await setAsideNow();
      expect(stored().fleetRestoreError.asWas).toEqual({ dump, file: FILE, kept: firstVolume, partial: oldVolume });
      expect(answer).toContain(`the pre-restore dump ${dump} holds the database as it was before the restore of ${FILE}`);
      expect(await finish()).toContain(`the volume ${oldVolume} under Kept data holds what a restore that did not finish left`);
    });

    it('a restore that found no database: the notice and the texts say there was none', async () => {
      damaged = false;
      let missing = true;
      docker.overrides.unshift({ match: a => missing && a.join(' ').includes('FROM pg_database WHERE datname'), answer: { ok: true, stdout: '0\n' } });
      await failAtDrop();
      missing = false;
      const first = stored().fleetRestoreError.asWas;
      expect(first).toEqual({ dump: null, file: FILE });
      const { answer, set } = await setAsideNow();
      expect(stored().fleetRestoreError.asWas).toEqual({ ...first, partial: oldVolume });
      expect(set.restoreNotice.asWas).toEqual(first);
      const none = `there was no database before the restore of ${FILE}`;
      for (const text of [answer, stored().fleetRestoreError.text]) expect(text).toContain(none);
      const warning = await finish();
      expect(warning).toContain(none);
      expect(warning).toContain(`the volume ${oldVolume} under Kept data holds what a restore that did not finish left`);
      expect(warning).not.toContain('holds the database as it was');
    });

    it('a restore whose dump is not on record: no volume is named as the database as it was', async () => {
      damaged = false;
      patchRegistry('a', { fleetRestoreError: { file: FILE, text: 't', at: '2026-12-20T05:00:00.000Z', doubt: true } });
      const { answer } = await setAsideNow();
      expect(stored().fleetRestoreError.asWas).toEqual({ file: FILE, partial: oldVolume });
      const unknown = `the manager has no record of which dump holds the database as it was before the restore of ${FILE}`;
      expect(answer).toContain(unknown);
      expect(await finish()).toContain(unknown);
    });

    describe('a kept volume that was deleted', () => {
      const drop = async (volume: string) => {
        run.volumes[volume] = 'absent';
        const set = stored().keptSets.find((s: any) => s.db.volume === volume).id;
        expect(await deleteKept('a', set)).toEqual({ success: true, text: KEPT_TEXT.xDroppedSet(volume) });
      };
      const saysGone = (text: string, volume: string) => {
        expect(text).toMatch(new RegExp(`volume ${volume}[^;:]* is no longer under Kept data`));
        expect(text).not.toMatch(new RegExp(`${volume} (?:under Kept data holds|holds|was set aside unchanged|was set aside and is unchanged)`));
      };

      it('is not said to be under Kept data, and no Put back is offered', async () => {
        await setAsideNow();
        const at = stored().fleetRestoreError.at;
        expect(fleetBackup.getFleetRestoreError('a')).toBe(stored().fleetRestoreError.text);
        await drop(oldVolume);
        expect(stored().keptSets).toBeUndefined();
        const notice = fleetBackup.getFleetRestoreError('a')!;
        expect(notice).toContain(`The volume ${oldVolume} is no longer under Kept data, and no kept database is left to put back: restore a dump`);
        const dismissed = fleetBackup.dismissShownRestoreNotice('a', at).error!;
        up = false;
        const notReady = (await next()).error;
        expect(notReady).toBe(`The volume ${oldVolume} was set aside and is no longer under Kept data, and the new database is not ready: it did not start (Error: no space left on device). No backup was changed and nothing was restored. Restore a dump again to go on; until then Running is refused`);
        up = true;
        claimDb.fail = 'toc';
        const refused = (await next()).error;
        expect(refused).toContain('could not be read');
        claimDb.fail = null;
        for (const text of [notReady, refused]) saysGone(text, oldVolume);
        for (const text of [dismissed, notReady, refused]) {
          expect(text).toContain('estore a dump');
          expect(text).not.toContain('put the kept data back');
        }
        const warning = await finish();
        saysGone(warning, oldVolume);
        expect(warning).toContain(`the volume ${oldVolume} held the database as it was before the restore of ${NEXT}`);
      });

      it('the volume of an unfinished restore: the earlier one is still named and offered', async () => {
        const real = oldVolume;
        await failAtDrop({ setAside: true });
        await setAsideNow();
        await drop(oldVolume);
        const notice = fleetBackup.getFleetRestoreError('a')!;
        expect(notice).toMatch(new RegExp(`The volume ${oldVolume} is no longer under Kept data$`));
        claimDb.fail = 'toc';
        const refused = (await next()).error;
        claimDb.fail = null;
        saysGone(refused, oldVolume);
        expect(refused).toContain(`. The volume ${oldVolume} held what a restore that did not finish left: the volume ${real} under Kept data holds the database as it was`);
        expect(refused).toContain('put the kept data back');
        const warning = await finish();
        for (const text of [refused, warning]) expect(text).toContain(`the volume ${real} under Kept data holds the database as it was`);
        saysGone(warning, oldVolume);
      });

      it('beside an earlier dump: the dump stays named', async () => {
        damaged = false;
        await failAtDrop();
        const { dump } = stored().fleetRestoreError.asWas;
        await setAsideNow();
        await drop(oldVolume);
        const warning = await finish();
        expect(warning).toContain(`the pre-restore dump ${dump} holds the database as it was`);
        saysGone(warning, oldVolume);
      });

      it('the volume a restore into the new database left as the database as it was: the notice says it is gone', async () => {
        const real = oldVolume;
        await failAtDrop({ setAside: true });
        expect(stored().fleetRestoreError.text).toContain(`${real} under Kept data`);
        expect(stored().fleetRestoreError.text).not.toContain('was set aside under Kept data');
        await drop(real);
        const notice = fleetBackup.getFleetRestoreError('a')!;
        expect(notice).toMatch(new RegExp(`The volume ${real} is no longer under Kept data$`));
        expect(notice).not.toContain('no kept database is left');
      });

      it('the earlier of two volumes: the notice says it is gone while the later one stays', async () => {
        const real = oldVolume;
        await failAtDrop({ setAside: true });
        await setAsideNow();
        await drop(real);
        expect(stored().fleetRestoreError.asWas).toMatchObject({ kept: real, partial: oldVolume });
        expect(fleetBackup.getFleetRestoreError('a')).toMatch(new RegExp(`The volume ${real} is no longer under Kept data$`));
      });

      it('both volumes: the notice names each once, and says that no kept database is left', async () => {
        const real = oldVolume;
        await failAtDrop({ setAside: true });
        await setAsideNow();
        await drop(real);
        await drop(oldVolume);
        expect(fleetBackup.getFleetRestoreError('a')).toBe(`${stored().fleetRestoreError.text}. The volume ${real} is no longer under Kept data. The volume ${oldVolume} is no longer under Kept data, and no kept database is left to put back: restore a dump`);
      });

      it('before a restore that then failed: its notice already says the volume is gone and is shown as it is', async () => {
        await setAsideNow();
        await drop(oldVolume);
        claimDb.fail = 'ensure';
        expect((await next()).success).toBe(false);
        claimDb.fail = null;
        const { text } = stored().fleetRestoreError;
        expect(text).toContain(`the volume ${oldVolume} held the database as it was before the restore of ${NEXT}, which could not start, and is no longer under Kept data`);
        expect(fleetBackup.getFleetRestoreError('a')).toBe(text);
      });

      it('only the empty database of an earlier set-aside is kept: no Put back is offered', async () => {
        const real = oldVolume;
        await setAsideNow();
        const empty = stored().fleetDb.volume;
        run.volumes[empty] = 'exists';
        expect(await putBack('a', stored().keptSets[0].id)).toMatchObject({ success: true });
        expect(stored().keptSets).toMatchObject([{ db: { volume: empty }, restoreNotice: { aside: true } }]);
        await setAsideNow();
        expect(oldVolume).toBe(real);
        expect(stored().keptSets).toHaveLength(2);
        await drop(real);
        claimDb.fail = 'toc';
        const refused = (await next()).error;
        claimDb.fail = null;
        expect(refused).toContain('could not be read');
        expect(refused).not.toContain('put the kept data back');
        expect(fleetBackup.getFleetRestoreError('a')).toContain('no kept database is left to put back: restore a dump');
      });

      it('a notice that a refused restore wrote again says it once', async () => {
        await setAsideNow();
        await drop(oldVolume);
        const said = fleetBackup.getFleetRestoreError('a')!;
        patchRegistry('a', { fleetRestoreError: { ...stored().fleetRestoreError, text: `${said}. Then a restore was refused` } });
        expect(fleetBackup.getFleetRestoreError('a')!.split('is no longer under Kept data')).toHaveLength(2);
      });
    });

    it.each([
      ['stopped before its drop', { doubt: true, beforeDrop: true }],
      ['finished', { doubt: false }],
    ])('a restore that %s leaves the volume set aside as the database as it was', async (_name, extra) => {
      damaged = false;
      patchRegistry('a', { fleetRestoreError: { file: FILE, text: 't', at: '2026-12-20T05:00:00.000Z', ...extra } });
      await setAsideNow();
      expect(stored().fleetRestoreError.asWas).toEqual({ dump: null, file: NEXT, kept: oldVolume });
    });
  });

  describe('Put back of the damaged volume after a restore into the new database succeeded', () => {
    let good = '';
    let volume = '';
    let back: any;
    beforeEach(async () => {
      claimDb.tables = 'f|f|f|f|f';
      expect((await restore({ setAside: true })).success).toBe(true);
      volume = oldVolume;
      good = stored().fleetDb.volume;
      run.volumes[good] = 'exists';
      run.execOverrides.push({ match: c => onDamaged() && / up -d/.test(c), answer: { ok: false, stderr: 'dependency failed to start' } });
      back = await putBack('a', stored().keptSets[0].id);
      expect(back.success).toBe(true);
      expect(stored().fleetDb.volume).toBe(volume);
      expect(composeVolume()).toBe(volume);
    });
    const goodSet = () => stored().keptSets.find((s: any) => s.db.volume === good).id;
    const wayBack = (id: string) => `This database could not start when a restore set it aside; Put back of the kept data of ${keptDate(id)} returns to the database used before. If that is refused while this one is still trying to start, wait a few minutes and press it again.`;
    const refusedUnchanged = async (): Promise<string> => {
      const before = fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8');
      docker.calls.length = 0;
      const r: any = await putBack('a', goodSet());
      expect(r).toMatchObject({ success: false, status: 409 });
      expect(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8')).toBe(before);
      expect(docker.calls.filter(a => a[0] === 'stop')).toEqual([]);
      return r.error;
    };

    it.each([
      ['is stopped', false, false],
      ['is started again by Docker after each end', true, false],
      ['runs for a moment between two failed starts', true, true],
    ])('the restored database comes back while the damaged one %s', async (_name, runs, moment) => {
      expect(stored().maintenance).toMatchObject({ state: 'off', settled: false });
      docker.running[CONTAINER] = runs;
      replaying = moment;
      if (moment) logText = `LOG:  starting PostgreSQL 16.4\n${PANIC}\nLOG:  starting PostgreSQL 16.4\n${PANIC}\nLOG:  starting PostgreSQL 16.4\n`;
      const r: any = await putBack('a', goodSet());
      expect(r.error).toBeUndefined();
      expect(r.success).toBe(true);
      expect(stored().fleetDb.volume).toBe(good);
      expect(composeVolume()).toBe(good);
      expect(stored().keptOp).toBeUndefined();
      expect(stored().maintenance).toMatchObject({ state: 'off', settled: true });
      expect(stored().keptSets).toMatchObject([{ by: 'restore', db: { volume } }]);
      expect(stored().keptSets[0].db.noStart).toBeUndefined();
      expect(containerManager.keptDeleteRefusal('a')).toContain(`docker volume rm ${volume}`);
      expect(deleting()).toEqual([]);
    });

    it('goes on after it stopped before the swap', async () => {
      const set = goodSet();
      run.beforeRename = (_f, to) => { if (to.endsWith('docker-compose.yml')) throw new Error('ENOSPC: no space left on device'); };
      expect(await putBack('a', set)).toMatchObject({ success: false, open: true });
      run.beforeRename = null;
      expect(stored().fleetDb.volume).toBe(volume);
      expect(await putBack('a', set)).toMatchObject({ success: true });
      expect(stored().fleetDb.volume).toBe(good);
      expect(stored().keptSets).toMatchObject([{ by: 'restore', db: { volume } }]);
    });

    it('docker does not answer for the database: refused, can\'t confirm', async () => {
      const reason = stored().maintenance.lastError;
      docker.running[CONTAINER] = null;
      const error = await refusedUnchanged();
      expect(error).toBe(KEPT_TEXT.pDownUnknown(reason, CONTAINER));
      expect(error).toContain("can't confirm");
    });

    it('docker does not answer and the record has no error: the refusal says the order has not finished', async () => {
      const { lastError: _e, ...m } = stored().maintenance;
      patchRegistry('a', { maintenance: m });
      docker.running[CONTAINER] = null;
      expect(await refusedUnchanged()).toBe(KEPT_TEXT.pDownUnknown('the order has not finished', CONTAINER));
    });

    it('a bot in Maintenance is asked for Off, also when docker does not answer', async () => {
      patchRegistry('a', { maintenance: { ...stored().maintenance, state: 'maintenance' } });
      expect(stored().maintenance.settled).toBe(false);
      docker.running[CONTAINER] = null;
      expect(await refusedUnchanged()).toBe(KEPT_TEXT.pOff);
    });

    const dbSet = (id: string, keptAt: string, name: string) => ({ id, keptAt, by: 'put-back', folder: null, db: { ...stored().fleetDb, volume: name } });

    it('stopped past the swap with no empty database set aside: the next press needs the Off confirmed', async () => {
      const set = goodSet();
      docker.running[CONTAINER] = false;
      let writes = 0;
      run.beforeRename = (_f, to) => { if (to.endsWith('docker-compose.yml') && ++writes === 2) throw new Error('ENOSPC: no space left on device'); };
      expect(await putBack('a', set)).toMatchObject({ success: false, open: true });
      run.beforeRename = null;
      expect(stored().fleetDb.volume).toBe(good);
      damaged = false;
      docker.running[CONTAINER] = true;
      patchRegistry('a', {
        keptSets: [...stored().keptSets, {
          ...dbSet('2026-11-01T00-00-00-000Z', '2026-11-01T00:00:00.000Z', 'v-empty'),
          restoreNotice: { file: FILE, text: 't', at: '2026-11-01T00:00:00.000Z', doubt: true, aside: true },
        }],
      });
      const rec = stored().keptOp;
      expect(rec).toBeTruthy();
      expect(await putBack('a', set)).toEqual({ success: false, status: 409, error: KEPT_TEXT.aUnsettled(stored().maintenance.lastError) });
      expect(stored().keptOp).toEqual(rec);
    });

    it('a period inside the reason does not drop the one before the way back', async () => {
      docker.running[CONTAINER] = true;
      replaying = true;
      logText = 'LOG:  starting PostgreSQL 16.4\n';
      const lastError = 'the container exited (3). Read its log';
      patchRegistry('a', { maintenance: { ...stored().maintenance, lastError } });
      expect(await refusedUnchanged()).toBe(`${KEPT_TEXT.aUnsettled(lastError)}. ${wayBack(goodSet())}`);
    });

    it('the database runs with no failed start yet: refused, and the text ends with the way back', async () => {
      docker.running[CONTAINER] = true;
      replaying = true;
      logText = 'LOG:  starting PostgreSQL 16.4\n';
      expect(await refusedUnchanged()).toBe(`${KEPT_TEXT.aUnsettled(stored().maintenance.lastError)}. ${wayBack(goodSet())}`);
    });

    it('the database runs and is not one that could not start: the refusal is the plain one', async () => {
      damaged = false;
      docker.running[CONTAINER] = true;
      const { noStart, ...fleetDb } = stored().fleetDb;
      expect(noStart).toBe(true);
      patchRegistry('a', { fleetDb });
      expect(await refusedUnchanged()).toBe(KEPT_TEXT.aUnsettled(stored().maintenance.lastError));
    });

    it('the answer of the Put back that brought it into use, and the outcome kept on record, end with the way back', () => {
      expect(stored().maintenance.settled).toBe(false);
      expect(back.text.endsWith(`. ${wayBack(goodSet())}`)).toBe(true);
      expect(back.warning.endsWith(`. ${wayBack(goodSet())}`)).toBe(true);
      expect(stored().keptLast.text).toBe(back.text);
    });

    it('names the newest kept set that holds another database, and none when there is none', async () => {
      docker.running[CONTAINER] = true;
      replaying = true;
      logText = 'LOG:  starting PostgreSQL 16.4\n';
      const plain = KEPT_TEXT.aUnsettled(stored().maintenance.lastError);
      const target = goodSet();
      const all = stored().keptSets;
      run.volumes['v-newer'] = 'exists';
      const newer = dbSet('2999-01-02T03-04-00-000Z', '2999-01-02T03:04:00.000Z', 'v-newer');
      const own = dbSet('2999-02-02T03-04-00-000Z', '2999-02-02T03:04:00.000Z', volume);
      const gone = dbSet('2999-03-02T03-04-00-000Z', '2999-03-02T03:04:00.000Z', 'v-gone');
      const folder = { id: '2999-04-02T03-04-00-000Z', keptAt: '2999-04-02T03:04:00.000Z', by: 'new-start', folder: '/x' };
      patchRegistry('a', { keptSets: [newer, ...all, own, gone, folder] });
      expect((await putBack('a', target) as any).error).toBe(`${plain}. ${wayBack(newer.id)}`);
      patchRegistry('a', { keptSets: [...all, newer, own, gone, folder] });
      expect((await putBack('a', target) as any).error).toBe(`${plain}. ${wayBack(newer.id)}`);
      patchRegistry('a', { keptSets: [own, gone, folder] });
      expect((await putBack('a', own.id) as any).error).toBe(plain);
    });

    it('the bot runs: refused', async () => {
      app.a = true;
      expect(await refusedUnchanged()).toBe(KEPT_TEXT.aRuns);
    });

    it('a damaged database that started after all is kept as any other', async () => {
      damaged = false;
      expect((await maintenance.runMaintenanceOrder('a', 'off', '')).settled).toBe(true);
      expect(await putBack('a', goodSet())).toMatchObject({ success: true });
      expect(stored().keptSets).toMatchObject([{ by: 'put-back', db: { volume } }]);
    });
  });

  describe('the way out for the volume set aside', () => {
    const timing = { ...KEPT_TIMING };
    afterEach(() => { Object.assign(KEPT_TIMING, timing); });
    beforeEach(async () => {
      Object.assign(KEPT_TIMING, { readyMs: 2, pollMs: 1 });
      claimDb.tables = 'f|f|f|f|f';
      expect((await restore({ setAside: true })).success).toBe(true);
      docker.overrides.unshift(
        { match: a => a[0] === 'run' && a.join(' ').includes('du -sk /from'), answer: { ok: true, stdout: '1000\t/from\nFilesystem 1024-blocks Used Available Capacity Mounted on\noverlay 99999999 1 52428800 1% /to\n' } },
        { match: a => a.includes('pg_isready') && a[1] === 'smdb-keptcopy-a', answer: { ok: false, stderr: 'no response' } },
      );
    });

    it('a Delete that fails says why, what stays and what to do, and doing it empties Kept data', async () => {
      const set = stored().keptSets[0].id;
      const failed: any = await deleteKept('a', set);
      expect(failed).toMatchObject({ success: false, open: true });
      expect(failed.error).toBe(KEPT_TEXT.xNoStart(oldVolume, 'the scratch copy did not accept connections within 0 s'));
      expect(failed.error).toContain('cannot be dumped because its database does not start');
      expect(failed.error).toContain(`the volume ${oldVolume} stays on the disk`);
      expect(failed.error).toContain(`docker volume rm ${oldVolume}`);
      expect(failed.error).not.toContain('Run Delete again, or Keep it');
      expect((await keepKept('a')).success).toBe(true);
      run.volumes[oldVolume] = 'absent';
      expect(await deleteKept('a', set)).toEqual({ success: true, text: KEPT_TEXT.xDroppedSet(oldVolume) });
      expect(containerManager.keptDeleteRefusal('a')).toBeNull();
    });

    it('the refusal of the bot\'s delete names the volume and the same way out', () => {
      const only = containerManager.keptDeleteRefusal('a')!;
      expect(only).toBe(`This bot keeps earlier data (1 under Kept data on its Database screen); nothing was changed. The volume ${oldVolume} cannot be dumped because its database does not start, so Delete leaves it on the disk. If nothing in it is needed any more, remove it in a shell with docker volume rm ${oldVolume}, which deletes its data for good, then use Delete under Kept data, which takes it off the list; if a Delete of it is open, choose Keep it first`);
      patchRegistry('a', { keptSets: [...stored().keptSets, { id: 'x', keptAt: 'x', by: 'new-start', folder: '/x' }] });
      const two = containerManager.keptDeleteRefusal('a')!;
      expect(two).toContain('(2 under Kept data on its Database screen)');
      expect(two).toContain('Put back or delete the rest first');
    });

    it('the refusal of the bot\'s delete names both volumes when two were set aside', () => {
      const first = stored().keptSets[0];
      patchRegistry('a', { keptSets: [first, { ...first, id: 'x', db: { ...first.db, volume: 'v-two' } }] });
      expect(containerManager.keptDeleteRefusal('a')).toBe(`This bot keeps earlier data (2 under Kept data on its Database screen); nothing was changed. The volumes ${oldVolume} and v-two cannot be dumped because their databases do not start, so Delete leaves them on the disk. If nothing in them is needed any more, remove them in a shell with docker volume rm ${oldVolume} v-two, which deletes their data for good, then use Delete under Kept data, which takes them off the list; if a Delete of one is open, choose Keep it first`);
    });

    it('the refusal of the bot\'s delete does not tell to remove the volume of a kept database that starts', () => {
      patchRegistry('a', { keptSets: [{ ...stored().keptSets[0], by: 'put-back' }] });
      expect(containerManager.keptDeleteRefusal('a')).toBe('This bot keeps earlier data (1 under Kept data on its Database screen); put back or delete each first; nothing was changed');
    });
  });

  it('needs the bot Off and stopped', async () => {
    patchRegistry('a', { maintenance: { ...stored().maintenance, state: 'maintenance' } });
    const r = await restore();
    expect(r.confirm).toBeUndefined();
    expect(r.error).toMatch(/choose Off on its State screen/);
    expect(r.error.endsWith('choose Off on its State screen, then restore again; nothing was changed')).toBe(true);
    patchRegistry('a', { maintenance: { ...stored().maintenance, state: 'off', settled: false, lastError: 'the database did not start' } });
    expect((await restore()).confirm?.kind).toBe('set-aside');
    app.a = true;
    const s = await restore({ setAside: true });
    expect(s.success).toBe(false);
    expect(stored().fleetDb.volume).toBe(oldVolume);
  });

  describe('NM174: a restore after a set-aside while the list of bots cannot be read', () => {
    beforeEach(async () => {
      upFails();
      await restore({ setAside: true });
      expect(stored().fleetRestoreError.aside).toBe(true);
      run.execCalls.length = 0;
    });
    afterEach(() => mendRegistry());

    it('stops with that reason before it touches anything, and the next one goes on', async () => {
      const before = fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8');
      breakAtLookup(() => containerManager.isBotBusy('a') !== null);
      expect((await restore()).error).toBe(`${fault()} Nothing was changed.`);
      expect(run.execCalls).toEqual([]);
      expect(claimDb.dropSeen).toBe(false);
      mendRegistry();
      const { chain, ...rest } = recordsIn(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8')).a;
      expect({ a: rest }).toEqual(recordsIn(before));
      expect(chain).toMatchObject({ kind: 'restore', step: 'check' });
      run.execOverrides.length = 0;
      claimDb.tables = 'f|f|f|f|f';
      expect((await restore()).success).toBe(true);
    });

    it('a list that does not read for one look only does not hide the open set-aside: the new database is brought up first', async () => {
      const real = containerManager.getBot;
      let done = false;
      vi.spyOn(containerManager, 'getBot').mockImplementation(id => {
        if (done || containerManager.isBotBusy('a') === null) return real(id);
        done = true;
        breakRegistry();
        const none = real(id);
        mendRegistry();
        expect(none).toBeNull();
        return none;
      });
      expect((await restore()).error).toBe(notReady('it did not start (Error: no space left on device)'));
      expect(done).toBe(true);
      expect(claimDb.dropSeen).toBe(false);
    });

    it('a list that stops reading once the new database is up: nothing is restored with the record from before, and the next restore goes on', async () => {
      run.execOverrides.length = 0;
      const real = maintenance.runOrderInOp;
      const off = vi.spyOn(maintenance, 'runOrderInOp').mockImplementation(async (...a) => { const r = await real(...a); breakRegistry(); return r; });
      expect((await restore()).error).toBe(`The list of bots stopped reading before the restore began, so nothing was restored: ${reason()}. Restore a dump again to go on`);
      expect(claimDb.dropSeen).toBe(false);
      off.mockRestore();
      mendRegistry();
      claimDb.tables = 'f|f|f|f|f';
      expect((await restore()).success).toBe(true);
    });

    it('a bot that left the list meanwhile: nothing is restored, and the answer names no fault of the file', async () => {
      run.execOverrides.length = 0;
      const real = maintenance.runOrderInOp;
      vi.spyOn(maintenance, 'runOrderInOp').mockImplementation(async (...a) => { const r = await real(...a); clearRegistry(); return r; });
      expect((await restore()).error).toBe('The bot is no longer on record, so nothing was restored');
      expect(claimDb.dropSeen).toBe(false);
    });

    it('stopped a step later: the reason is the file, and the answer still names the volume set aside', async () => {
      let n = 0;
      breakAtLookup(() => ++n === 2);
      expect(await prepareNewDatabase('a', FILE, false, 'restore')).toBe(notReady(reason()));
      expect(run.execCalls).toEqual([]);
    });
  });

  it('NM174: no question while the list of bots cannot be read, and the answer says why', async () => {
    breakRegistry();
    try {
      expect(await setAsideOffer('a', FILE)).toEqual({ why: fault() });
    } finally {
      mendRegistry();
    }
    expect(await setAsideOffer('none', FILE)).toBeNull();
  });

  describe('NM152: a damaged database with replication enabled', () => {
    const REPLICATION = { role: 'smdb_join', password: '', hostPort: 15432, publicHost: 'pub.example', certHost: 'pub.example' };
    const SLOT = `fleet_standby_${'0'.repeat(32)}`;
    const slotRead = (a: string[]) => a[0] === 'run' && a.includes('/pgdata/pg_replslot');
    const slots = (answer: { ok: boolean; stdout?: string; stderr?: string }) => { docker.overrides.unshift({ match: slotRead, answer }); };
    const record = (over: Record<string, unknown>) => patchRegistry('a', { fleetDb: { ...stored().fleetDb, ...over } });
    const refused = (why: string) => `Its volume is not set aside from here: ${why}, and a database elsewhere can hold newer data than a backup. A live copy becomes the main with Take over on its machine. `
      + "If there is none to take over, a backup can be restored in a new instance of the bot on this manager: install it with a database of its own, copy the dump alone from backups/a/fleet-postgres into backups/<new instance id>/fleet-postgres (both under the manager's data folder) under a name that does not end in .dump, rename it there to moved-<name>.dump, and restore it on the new instance's Database screen with that bot in Maintenance or Off. Keep this bot Off then, so that only one of the two runs; nothing was changed";
    beforeEach(() => { record({ replication: REPLICATION }); });

    it('nothing points at a copy: the question of a database without replication, and what was looked at', async () => {
      const r = await restore();
      expect(r.confirm?.kind).toBe('set-aside');
      expect(r.confirm.text).toMatch(/this screen says where it stopped\. Replication is enabled on this database\. The manager found no live copy and no former main on record, no other address in the Database URL and no replication slot; /);
      expect(docker.calls.filter(slotRead)).toEqual([['run', '--rm', '--network', 'none', '-v', `${oldVolume}:/pgdata:ro`, '--entrypoint', 'ls', 'postgres:16-alpine', '-A', '/pgdata/pg_replslot']]);
    });

    it('after the yes the volume is kept with its replication record, and the new database has none', async () => {
      claimDb.tables = 'f|f|f|f|f';
      const r = await restore({ setAside: true });
      expect(r.error).toBeUndefined();
      expect(r.success).toBe(true);
      expect(stored().keptSets).toMatchObject([{ by: 'restore', db: { volume: oldVolume, replication: { publicHost: 'pub.example' } } }]);
      expect(stored().fleetDb.volume).not.toBe(oldVolume);
      expect(stored().fleetDb.replication).toBeUndefined();
      expect(deleting()).toEqual([]);
    });

    it.each([
      ['a replication slot', () => slots({ ok: true, stdout: `${SLOT}\n` }), `its files hold the place of a live copy (replication slot ${SLOT})`],
      ['slots that cannot be read', () => slots({ ok: false, stderr: 'ls: /pgdata/pg_replslot: No such file or directory\n' }), "replication is enabled on it, and the manager can't confirm that no live copy follows it, because its replication slots could not be read (ls: /pgdata/pg_replslot: No such file or directory)"],
      ['a former main', () => record({ formerMain: { code: 'x', slot: 's', machine: 'old-main', host: 'old.example', port: 15432, generation: 1, at: 'x' } }), 'old-main is on record as the main before this one'],
      ['a second main', () => record({ mainConflict: { machine: 'other-main', host: 'o.example', port: 15432, generation: 1, at: 'x' } }), 'other-main is on record as a second main'],
      ['a live copy of its own', () => patchRegistry('a', { fleetDbReplica: { containerName: 'c', volume: 'v', slot: SLOT, primaryHost: 'm.example', primaryPort: 15432, certHost: 'c' } }), 'this bot also has a live copy on record'],
      ['a joined main', () => patchRegistry('a', { fleetJoin: { code: 'x', host: 'm.example', port: 15432, db: 'smdb', fp: 'x', machine: 'joined-main', joinedAt: 'x' } }), 'this bot joined the main on joined-main'],
      ['the copies an unfinished push left on record', () => record({ pushBroken: { at: 'x', safetyDump: 'pre-receive-x.dump', generation: 1, copies: [{ host: 'c.example', port: 15432, slot: SLOT, cert: 'x', machine: 'copy-machine' }] } }), 'live copies are on record (copy-machine)'],
      ['a Database URL with a second address', () => envManager.setEnvVars('a', { DATA_BACKEND_URL: `${envManager.getEnvVars('a').DATA_BACKEND_URL},postgresql://smdb:x@copy.example:15432/smdb` }), 'its Database URL lists more than one database address'],
      ['another bot of this manager that copies it', () => {
        seedBot({ sourceUrl: SMDB }, 'b');
        patchRegistry('b', { fleetDbReplica: { containerName: 'c', volume: 'v', slot: SLOT, primaryHost: 'PUB.example', primaryPort: 15432, certHost: 'c' } });
      }, 'Bot b on this manager is on record as one that follows it'],
    ] as Array<[string, () => void, string]>)('%s: no question and no set-aside, and the refusal names both ways on', async (_name, setup, why) => {
      setup();
      const r = await restore();
      expect(r.confirm).toBeUndefined();
      expect(r.error).toBe(`The database keeps restarting, so nothing was restored. The database ends with this error at every start: ${PANIC}. ${refused(why)}`);
      expect((await restore({ setAside: true })).error).toBe(refused(why));
      expect(stored().fleetDb.volume).toBe(oldVolume);
      expect(stored().keptSets).toBeUndefined();
    });

    describe('NM174: the list of bots stops reading while the volume is about to be set aside', () => {
      const follower = () => {
        seedBot({ sourceUrl: SMDB }, 'b');
        patchRegistry('b', { fleetDbReplica: { containerName: 'c', volume: 'v', slot: SLOT, primaryHost: 'pub.example', primaryPort: 15432, certHost: 'c' } });
      };
      /** Runs `then` once, at the first docker call `at` picks. */
      const whenCalled = (at: (a: string[]) => boolean, then: () => void) => {
        let done = false;
        docker.overrides.unshift({ match: a => { if (!done && at(a)) { done = true; then(); } return false; }, answer: { ok: true } });
      };
      const untouched = () => {
        expect(docker.calls.filter(a => a[0] === 'stop')).toEqual([]);
        expect(stored().fleetDb.volume).toBe(oldVolume);
        expect(stored().keptSets).toBeUndefined();
        expect(composeVolume()).toBe(oldVolume);
      };
      afterEach(() => mendRegistry());

      it('while the log is read, and it reads again at the next docker call: refused, and the follower on record is not passed over', async () => {
        follower();
        whenCalled(a => a[0] === 'logs', breakRegistry);
        whenCalled(slotRead, mendRegistry);
        const { error } = await restore({ setAside: true });
        expect(error).toBe(`${reason()}; nothing was changed`);
        mendRegistry();
        untouched();
      });

      it('while the slots are read: refused with the same reason', async () => {
        whenCalled(slotRead, breakRegistry);
        const { error } = await restore({ setAside: true });
        expect(error).toBe(`${reason()}; nothing was changed`);
        mendRegistry();
        untouched();
      });

      it('a bot that is recorded as a follower while the slots are read is found before the database is stopped', async () => {
        whenCalled(slotRead, follower);
        expect((await restore({ setAside: true })).error).toBe(refused('Bot b on this manager is on record as one that follows it'));
        untouched();
      });

      describe('while the database container is stopped, which can take a minute', () => {
        const STOP = '; its database container was stopped, and nothing else was changed';
        const asBefore = () => {
          expect(stored().fleetDb.volume).toBe(oldVolume);
          expect(stored().keptSets).toBeUndefined();
          expect(composeVolume()).toBe(oldVolume);
        };

        it('a bot recorded as a follower meanwhile is found, and the volume is not set aside', async () => {
          whenCalled(a => a[0] === 'stop', follower);
          expect((await restore({ setAside: true })).error).toBe(refused('Bot b on this manager is on record as one that follows it').replace('; nothing was changed', STOP));
          asBefore();
        });

        it('a list that stops reading meanwhile is the reason, and the stop is told', async () => {
          whenCalled(a => a[0] === 'stop', breakRegistry);
          expect((await restore({ setAside: true })).error).toBe(`${reason()}${STOP}`);
          mendRegistry();
          asBefore();
        });
      });

      it('during the last check: refused with that reason, not with a volume name that is taken', async () => {
        vi.spyOn(keptTools, 'sharersRefusal').mockImplementation(async () => { breakRegistry(); return null; });
        const { error } = await restore({ setAside: true });
        expect(error).toBe(`${reason()}; nothing was changed`);
        mendRegistry();
        untouched();
      });

      it('between the two reads of the bot: the reason is the file, not a missing database', async () => {
        let n = 0;
        breakAtLookup(() => ++n === 2);
        expect(await prepareNewDatabase('a', FILE, true, 'restore')).toBe(`${fault()} Nothing was changed.`);
        mendRegistry();
        untouched();
      });
    });

    it('without replication the slots are not read and the question is the plain one', async () => {
      record({ replication: undefined });
      expect((await restore()).confirm.text).toMatch(/this screen says where it stopped\.$/);
      expect(docker.calls.filter(slotRead)).toEqual([]);
    });
  });
});

describe('NM89 H8: a dump of another install', () => {
  const FULL = { live: 'postgres', storeId: 'store-mine', flippedAt: 5, migration: 'm1' };
  const TEXT_CAP = 16 * 1024 * 1024;
  const metaRowsOfLength = (n: number) => {
    const base = metaRows('store-mine');
    return base.replace('schema_version\t12', `schema_version\t${'1'.repeat(n - base.length + '12'.length)}`);
  };
  beforeEach(() => { fs.writeFileSync(MARKER(), JSON.stringify(FULL)); });

  it('asks before anything changes', async () => {
    h.storeRows = metaRows('store-other');
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.confirm?.kind).toBe('other-store');
    expect(r.confirm.text).toContain('another install');
    expect(`${r.error}${r.confirm.text}`).not.toMatch(/store-mine|store-other/);
    expect(claimDb.dropSeen).toBe(false);
    expect(marker()).toEqual(FULL);
    expect(stored().fleetRestoreError).toBeUndefined();
  });

  it('after the yes and the restore, the recorded id is reset and the rest of the record stays', async () => {
    h.storeRows = metaRows('store-other');
    const r = await restore({ otherStore: true });
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    expect(claimDb.dropSeen).toBe(true);
    expect(marker()).toEqual({ ...FULL, storeId: null });
  });

  it('the yes does not touch the record when the restore fails', async () => {
    h.storeRows = metaRows('store-other');
    claimDb.fail = 'ensure';
    const r = await restore({ otherStore: true });
    expect(r.success).toBe(false);
    expect(marker()).toEqual(FULL);
  });

  it('a record that cannot be reset is a restore that did not finish', async () => {
    h.storeRows = metaRows('store-other');
    run.beforeRename = (_f, to) => { if (to.endsWith('.backend.json')) throw new Error('EACCES: permission denied'); };
    const r = await restore({ otherStore: true });
    expect(r.success).toBe(false);
    expect(r.error).toContain('EACCES');
    expect(stored().fleetRestoreError.text).toContain('EACCES');
    expect(marker()).toEqual(FULL);
  });

  describe('with a second bot on the same database', () => {
    const MARKER_B = () => path.join(dataDirOf('b'), '.backend.json');
    const markerB = () => JSON.parse(fs.readFileSync(MARKER_B(), 'utf-8'));
    beforeEach(() => {
      seedBot({ sourceUrl: SMDB }, 'b');
      envManager.setEnvVars('b', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: envManager.getEnvVars('a').DATA_BACKEND_URL });
      fs.mkdirSync(dataDirOf('b'), { recursive: true });
      fs.writeFileSync(MARKER_B(), JSON.stringify(FULL));
      h.storeRows = metaRows('store-other');
    });

    it('names it in the question and clears both recorded ids', async () => {
      const q = await restore();
      expect(q.confirm?.kind).toBe('other-store');
      expect(q.confirm.text).toContain('Bot b');
      expect(markerB()).toEqual(FULL);
      const r = await restore({ otherStore: true });
      expect(r.error).toBeUndefined();
      expect(marker()).toEqual({ ...FULL, storeId: null });
      expect(markerB()).toEqual({ ...FULL, storeId: null });
    });

    it('asks when only the second bot records another store, and clears only that one', async () => {
      h.storeRows = metaRows('store-mine');
      fs.writeFileSync(MARKER_B(), JSON.stringify({ ...FULL, storeId: 'store-b' }));
      expect((await restore()).confirm?.text).toContain('Bot b');
      expect((await restore({ otherStore: true })).success).toBe(true);
      expect(marker()).toEqual(FULL);
      expect(markerB().storeId).toBeNull();
    });

    it('names the bot whose id could not be cleared', async () => {
      run.beforeRename = (_f, to) => { if (to === MARKER_B()) throw new Error('EACCES: permission denied'); };
      const r = await restore({ otherStore: true });
      run.beforeRename = null;
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/Bot b.*EACCES/);
      expect(marker().storeId).toBeNull();
      expect(stored().fleetRestoreError.text).toContain('Bot b');
    });

    it('names both bots when neither id could be cleared', async () => {
      run.beforeRename = (_f, to) => { if (to.endsWith('.backend.json')) throw new Error('EACCES: permission denied'); };
      const r = await restore({ otherStore: true });
      run.beforeRename = null;
      const unclear = (who: string, file: string) => `the store id ${who} recorded could not be cleared (${file} could not be written (EACCES: permission denied)), so ${who} refuses the restored database until a restore clears it`;
      expect(r.success).toBe(false);
      expect(r.error).toContain(`The dump ${FILE} was restored, but ${unclear('the bot', MARKER())}; ${unclear('Bot b', MARKER_B())}. The bot stays off, and Running is refused`);
    });

    it('the log names each bot whose store id was cleared', async () => {
      expect((await restore({ otherStore: true })).success).toBe(true);
      for (const who of ['Bot a', 'Bot b']) {
        expect(vi.mocked(console.log)).toHaveBeenCalledWith(`[FleetBackup] Restore of ${FILE} on ${CONTAINER}: the store id ${who} recorded was cleared; it takes the restored store at its next start`);
      }
    });

    it('an operation on the second bot is named also while the backup slot of this one is taken', async () => {
      let end = () => {};
      const op = containerManager.withExternalBotOp('b', 'update', () => new Promise<void>((r) => { end = r; }));
      expect(claimFleetBackupBusy('a')).toBe(true);
      try {
        expect((await restore()).error).toBe("Operation 'update' is running on Bot b, which shares this database; wait for it before restoring a dump (nothing was changed)");
      } finally {
        releaseFleetBackupBusy('a');
        end();
        await op;
      }
    });

    it('an unreadable record of the second bot refuses the restore by name', async () => {
      fs.writeFileSync(MARKER_B(), '{ broken');
      const r = await restore({ otherStore: true });
      expect(r.success).toBe(false);
      expect(r.error).toContain('Bot b');
      expect(claimDb.dropSeen).toBe(false);
    });
  });

  it.each([
    ['the same store', () => { h.storeRows = metaRows('store-mine'); }],
    ['a store a migration made from the recorded one', () => { h.storeRows = metaRows('store-new', ['store-mine']); }],
    ['a data folder that records no store yet', () => { fs.writeFileSync(MARKER(), JSON.stringify({ ...FULL, storeId: null })); h.storeRows = metaRows('store-other'); }],
    ['a data folder with no record', () => { fs.rmSync(MARKER()); h.storeRows = metaRows('store-other'); }],
    ['a table of exactly 16 MB', () => { h.storeRows = metaRowsOfLength(TEXT_CAP); }],
    ['a dump whose first line is the COPY line', () => { h.storeRows = metaRows('store-mine').slice(metaRows('store-mine').indexOf('COPY ')); }],
    ['a table whose first column is value', () => { h.storeRows = '--\nCOPY smdb_data.meta (value, key) FROM stdin;\n"store-mine"\tstore_id\n\\.\n'; }],
    ['a dump with another table after it that holds another store id', () => { h.storeRows = `${metaRows('store-mine')}COPY smdb_data.other (key, value) FROM stdin;\nstore_id\t"store-other"\n\\.\n`; }],
  ])('no question for %s', async (_name, setup) => {
    setup();
    const was = fs.existsSync(MARKER()) ? marker() : null;
    const r = await restore();
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    expect(fs.existsSync(MARKER()) ? marker() : null).toEqual(was);
  });

  it('a dump with no store id asks too', async () => {
    h.storeRows = metaRows(null);
    expect((await restore()).confirm?.kind).toBe('other-store');
  });

  const share = (id: string) => {
    seedBot({ sourceUrl: SMDB }, id);
    envManager.setEnvVars(id, { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: envManager.getEnvVars('a').DATA_BACKEND_URL });
    fs.mkdirSync(dataDirOf(id), { recursive: true });
    fs.writeFileSync(path.join(dataDirOf(id), '.backend.json'), JSON.stringify(FULL));
  };
  it.each([
    ['this bot alone', true, [], "this bot's data folder records", '', 'the recorded store id'],
    ['this bot and one other', true, ['b'], 'the data folders of this bot and of Bot b record', ' (Bot b also uses it)', 'each of those recorded store ids'],
    ['this bot and two others', true, ['b', 'c'], 'the data folders of this bot and of Bot b, Bot c record', ' (Bot b, Bot c also use it)', 'each of those recorded store ids'],
    ['one other bot', false, ['b'], 'the data folder of Bot b records', ' (Bot b also uses it)', 'the recorded store id'],
    ['two other bots', false, ['b', 'c'], 'the data folder of Bot b, Bot c records', ' (Bot b, Bot c also use it)', 'each of those recorded store ids'],
  ] as Array<[string, boolean, string[], string, string, string]>)('the whole question for a dump with no store id when a store is recorded by %s', async (_name, own, others, whose, shared, cleared) => {
    if (!own) fs.writeFileSync(MARKER(), JSON.stringify({ ...FULL, storeId: null }));
    others.forEach(share);
    h.storeRows = metaRows(null);
    expect((await restore()).confirm).toEqual({
      kind: 'other-store',
      text: `The dump ${FILE} holds no store id, and ${whose} one, so the manager can't confirm that the dump is a backup of this database. `
        + `Restoring it replaces everything in this bot's database${shared} with what the dump holds. `
        + `After the restore the manager clears ${cleared}, so that the restored store is taken at the next start; without that the database is refused.`,
    });
    expect(claimDb.dropSeen).toBe(false);
  });

  it('Run the main here again restores a dump of another store without a question', async () => {
    h.storeRows = metaRows('store-other');
    const r: any = await containerManager.withExternalBotOp('a', 'run-again', () => fleetBackup.restoreUnderLane('a', FILE, 'run-again'));
    expect(r.error).toBeUndefined();
    expect(r.confirm).toBeUndefined();
    expect(r.success).toBe(true);
    expect(claimDb.dropSeen).toBe(true);
    expect(h.storeReads).toEqual([]);
    expect(marker()).toEqual(FULL);
  });

  it('an unreadable record of this bot refuses the restore and calls it this bot', async () => {
    fs.writeFileSync(MARKER(), 'null');
    expect((await restore()).error).toBe(`The manager can't confirm that the dump is a backup of this bot, so the restore was refused, and nothing was changed: ${MARKER()} could not be read (it does not hold a JSON object)`);
  });

  it('reads the store id in the dump once for two bots on the database', async () => {
    share('b');
    h.storeRows = metaRows('store-other');
    expect((await restore()).confirm?.text).toContain('the data folders of this bot and of Bot b record');
    expect(h.storeReads).toHaveLength(1);
  });

  it('reads the store id from the data of the one table, with a time limit', async () => {
    h.storeRows = metaRows('store-other');
    await restore();
    expect(h.storeReads).toEqual([['exec', '-i', CONTAINER, ...WHOLE, 'timeout', '-s', 'KILL', '600', 'pg_restore', '--data-only', '-n', 'smdb_data', '-t', 'meta', '-f', '-']]);
  });

  it('a read of the store id that runs past its limit refuses with that reason', async () => {
    h.storeCode = 137;
    h.onStoreRead = () => {
      const real = Date.now;
      vi.spyOn(Date, 'now').mockImplementation(() => real() + 600_000);
    };
    expect((await restore()).error).toBe(`The dump ${FILE} could not be read, so the restore was refused, and nothing was changed: reading its store id took more than 10 minutes`);
    expect(claimDb.dropSeen).toBe(false);
  });

  it('a dump pg_restore cannot read for its store id refuses by the name of the dump', async () => {
    h.storeFails = true;
    expect((await restore()).error).toBe(`The dump ${FILE} could not be read, so the restore was refused, and nothing was changed: pg_restore exited with code 1: pg_restore: error: could not read from input file`);
    expect(claimDb.dropSeen).toBe(false);
  });

  it.each([
    ['this bot', true, [], "this bot's data folder"],
    ['one other bot', false, ['b'], 'the data folder of Bot b'],
    ['two other bots', false, ['b', 'c'], 'the data folder of Bot b, Bot c'],
  ] as Array<[string, boolean, string[], string]>)('the refusal of a dump of another store names the data folder of %s', async (_name, own, others, whose) => {
    if (!own) fs.writeFileSync(MARKER(), JSON.stringify({ ...FULL, storeId: null }));
    others.forEach(share);
    h.storeRows = metaRows('store-other');
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.error).toBe(`The dump ${FILE} was not restored, and nothing was changed: it holds another store than the one ${whose} records`);
    expect(claimDb.dropSeen).toBe(false);
  });

  it('docker does not answer for one bot after another was stopped and did not start again', async () => {
    share('b');
    share('c');
    h.storeRows = metaRows('store-mine');
    vi.mocked(containerManager.runningInstanceContainers).mockImplementation(async (id: string) => (id === 'c' ? null : id === 'b' ? ['botb-app'] : []));
    vi.spyOn(containerManager, 'stopBot').mockResolvedValue({ success: true } as any);
    vi.spyOn(containerManager, 'startBot').mockResolvedValue({ success: false, error: 'no such image' } as any);
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.error).toBe('Docker could not say whether instance Bot c is running, so the restore was refused; these instances were stopped and could not be restarted: Bot b (start them by hand)');
    expect(r.steps.stopped).toEqual(['b']);
    expect(claimDb.dropSeen).toBe(false);
  });

  it('an unreadable record or an unreadable dump refuses with the reason', async () => {
    fs.writeFileSync(MARKER(), '{ broken');
    const r = await restore({ otherStore: true });
    expect(r.success).toBe(false);
    expect(r.confirm).toBeUndefined();
    expect(r.error).toContain('.backend.json');
    fs.writeFileSync(MARKER(), JSON.stringify(FULL));
    h.storeFails = true;
    const s = await restore({ otherStore: true });
    expect(s.success).toBe(false);
    expect(s.error).toContain('could not read from input file');
    expect(claimDb.dropSeen).toBe(false);
  });

  it('a record that exists and cannot be read refuses the restore', async () => {
    fs.rmSync(MARKER());
    fs.mkdirSync(MARKER());
    h.storeRows = metaRows('store-other');
    const r = await restore({ otherStore: true });
    expect(r.success).toBe(false);
    expect(r.error).toContain(`${MARKER()} could not be read (EISDIR`);
    expect(claimDb.dropSeen).toBe(false);
  });

  it.each(['null', '5', '["store-mine"]'])('a record that holds %s and no JSON object refuses the restore', async (text) => {
    fs.writeFileSync(MARKER(), text);
    h.storeRows = metaRows('store-other');
    const r = await restore({ otherStore: true });
    expect(r.success).toBe(false);
    expect(r.error).toContain(`${MARKER()} could not be read (it does not hold a JSON object)`);
    expect(claimDb.dropSeen).toBe(false);
  });

  it('a record that names the earlier store again after the write is a restore that did not finish', async () => {
    h.storeRows = metaRows('store-other');
    run.afterRename = (_f, to) => { if (to === MARKER()) fs.writeFileSync(MARKER(), JSON.stringify(FULL)); };
    const r = await restore({ otherStore: true });
    run.afterRename = null;
    const said = `the store id the bot recorded could not be cleared (${MARKER()} still records the earlier store after the write), so the bot refuses the restored database until a restore clears it`;
    expect(r.success).toBe(false);
    expect(r.error).toContain(said);
    expect(stored().fleetRestoreError.text).toContain(said);
  });

  it.each(['b', 'f', 'n', 'r', 't', 'v'])('a dump whose store id holds the control character of the COPY escape %s refuses the restore', async (c) => {
    h.storeRows = metaRows(`store\\${c}mine`);
    const r = await restore({ otherStore: true });
    expect(r.success).toBe(false);
    expect(r.error).toContain('its store id could not be read');
    expect(claimDb.dropSeen).toBe(false);
  });

  it('a table longer than 16 MB refuses the restore', async () => {
    h.storeRows = metaRowsOfLength(TEXT_CAP + 1);
    const r = await restore({ otherStore: true });
    expect(r.success).toBe(false);
    expect(r.error).toContain('its table smdb_data.meta is longer than 16 MB');
    expect(claimDb.dropSeen).toBe(false);
  });

  it.each([
    ['a dump without the table', () => '--\n-- PostgreSQL database dump\n--\n'],
    ['a dump that holds a lineage and no store id', () => metaRows(null, ['store-mine'])],
  ])('%s asks and says that it holds no store id', async (_name, text) => {
    h.storeRows = text();
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.confirm?.kind).toBe('other-store');
    expect(r.error).toContain('it holds no store id');
    expect(claimDb.dropSeen).toBe(false);
  });

  it.each([
    ['is cut short', '(key, value) FROM stdin;\nstore_id\t"store-other"\n'],
    ['has no key column', '(name, value) FROM stdin;\nstore_id\t"store-other"\n\\.\n'],
    ['has no value column', '(key, data) FROM stdin;\nstore_id\t"store-other"\n\\.\n'],
    ['has text after the end of its COPY line', '(key, value) FROM stdin; x\nstore_id\t"store-other"\n\\.\n'],
  ])('a table that %s refuses the restore', async (_name, rest) => {
    h.storeRows = `COPY smdb_data.meta ${rest}`;
    const r = await restore({ otherStore: true });
    expect(r.success).toBe(false);
    expect(r.error).toContain('its table smdb_data.meta could not be read');
    expect(claimDb.dropSeen).toBe(false);
  });

  it('the reader answers only the texts of the lineage, and an empty one when the dump has none', () => {
    const read = (text: string) => {
      const reader = new StoreIdReader(findAppCapabilities(SMDB)!.companionDb!.store!);
      reader.push(Buffer.from(text));
      return reader.end();
    };
    expect(read(metaRows('store-new', ['store-mine', 5, null] as string[]))).toEqual({ ok: true, id: 'store-new', lineage: ['store-mine'] });
    expect(read(metaRows('store-new'))).toEqual({ ok: true, id: 'store-new', lineage: [] });
    expect(read('--\n')).toEqual({ ok: true, id: null, lineage: [] });
  });
});

it('the maintenance state of the fixture is a settled Off', () => {
  expect(containerManager.getBot('a')?.maintenance).toMatchObject({ state: 'off', settled: true });
});
