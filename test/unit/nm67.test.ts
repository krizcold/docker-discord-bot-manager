import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil, TEST_WAIT_MS } from './wait';

// NM67: a stuck write fence warning is kept in the instance record across a manager restart, a maintenance order's
// start shows the fence warning a Start shows, and the hand lift says the database must run. The harness is
// nm51.test.ts's (the real lanes and startFleetDbSidecar over a faked database whose data folder is a real temp folder).
const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm67-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

type Live = { readOnly: boolean; hba: boolean };
const st = vi.hoisted(() => ({
  log: [] as string[],
  files: {} as Record<string, string>,
  running: false as boolean | null,
  volume: 'exists' as 'exists' | 'absent' | 'unknown',
  live: { readOnly: false, hba: false } as { readOnly: boolean; hba: boolean },
  fenceWriteFails: false,
  upFails: false,
  readyFails: false,
  settingsFail: false,
  dumpFails: false,
  retireFails: false,
  identity: '7001|2',
  /** The server starts without reading the volume's files (another volume mounted). */
  startIgnoresFiles: false,
  /** Docker reads the container running and restarting: psql fails until its server is up, which reads the files then. */
  restarting: false,
  /** The start fence script's undo cannot move a file back. */
  undoFails: false,
  /** What docker shows on the container's data folder. */
  mounts: ['volume bot-a-pgdata'] as string[],
  /** How many TCP probes answer neither way (a timeout) before they answer as the loaded pg_hba says. */
  tcpInconclusive: 0,
  /** The fence-layer read fails (fenceLayers answers null). */
  layersFail: false,
  /** What a TCP login that pg_hba admits fails with; null logs in. */
  tcpDenial: null as string | null,
  /** A restart ends with the server having loaded the read-only default and the owner file, but pg_hba before its lines. */
  restartBeforeHba: false,
  /** docker stop of the database container fails. */
  stopFails: false,
  /** What pg_is_in_recovery() answers over psql. */
  inRecovery: '',
  /** Runs once as the fence-layer read is answered, before its answer reaches the manager. */
  onLayersRead: null as null | (() => void),
}));

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const openSync = (file: any, ...rest: any[]) => {
    const target = String(file);
    if (real.existsSync(target) && real.statSync(target).isDirectory()) {
      const standIn = `${tmp.dir}/dir-stand-in`;
      real.writeFileSync(standIn, '');
      return real.openSync(standIn, 'r+');
    }
    return (real.openSync as any)(file, ...rest);
  };
  return { ...real, openSync, default: { ...real, openSync } };
});
vi.mock('../../src/config/appCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/config/appCapabilities')>()),
  findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL' } } }),
}));
vi.mock('../../src/env/manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/env/manager')>()),
  getEnvVarsWithStatus: () => ({ vars: { DATABASE_URL: 'postgres://bot-a-postgres/app' }, corrupt: false, undecryptable: [] }),
  getEnvVars: () => ({ DATABASE_URL: 'postgres://bot-a-postgres/app' }),
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  volumeState: (name: string) => (name.endsWith('-replica-data') ? 'absent' : st.volume),
  containerMounts: () => ({ ok: true as const, mounts: st.mounts }),
}));
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return {
    ...real,
    runningNonSidecarContainers: async () => [],
    deployedComposeExists: () => true,
    retireFleetDbSidecar: async () => {
      st.log.push('retire');
      if (st.retireFails) return { success: false, error: 'volume busy' };
      st.running = false;
      st.volume = 'absent';
      return { success: true };
    },
    applyFleetDbReplicaService: async () => ({ success: false, error: 'fake apply failure' }),
  };
});
vi.mock('../../src/instance/appHookClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/appHookClient')>()),
  capabilityRefusal: () => null,
}));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = require('events') as typeof import('events');
  const { PassThrough } = require('stream') as typeof import('stream');
  const { runOnDataDir } = await import('./fence-fake');
  const MARK = '# smdb-write-fence';
  const PGDATA = '/var/lib/postgresql/data';
  const load = (): Live => ({
    readOnly: /^default_transaction_read_only = 'on'$/m.test(st.files['postgresql.auto.conf'] ?? ''),
    hba: (st.files['pg_hba.conf'] ?? '').split('\n').some(l => l.startsWith('host all all all reject') && l.endsWith(MARK)),
  });
  const fenceLines = () => (st.files['pg_hba.conf'] ?? '').split('\n').filter(l => l.endsWith(MARK));
  const owners = () => Array.from(new Set(fenceLines().map(l => /smdb-fence-owner=([a-z]+:[0-9]+) /.exec(l)?.[1] ?? '-'))).join(',');
  const ownerFile = () => (st.files['smdb-fence-owner'] ?? '').trim();
  const ro = () => (st.live.readOnly ? 'on' : 'off');
  const container = (args: string[]) => args.find((a, i) => i > 0 && !a.startsWith('-') && !['-e', '-u'].includes(args[i - 1])) ?? '';
  const runScript = async (script: string, dir: string) => {
    const r = await runOnDataDir(script, dir, st.files);
    st.files = r.files;
    return r.out;
  };
  const answerSql = (sql: string): string => {
    if (sql.includes("current_setting('hba_file') ||")) {
      if (st.settingsFail) throw new Error('FATAL:  the database system is shutting down');
      return `${PGDATA}/pg_hba.conf|off|0|0|${ro()}|${ownerFile()}|${fenceLines().length}|${owners()}\n`;
    }
    if (sql.includes('ALTER SYSTEM SET default_transaction_read_only = on')) {
      const kept = (st.files['postgresql.auto.conf'] ?? '').split('\n').filter(l => l && !l.startsWith('default_transaction_read_only'));
      st.files['postgresql.auto.conf'] = `${[...kept, "default_transaction_read_only = 'on'"].join('\n')}\n`;
      st.live = load();
      return '';
    }
    if (sql.includes('ALTER SYSTEM RESET default_transaction_read_only')) {
      st.files['postgresql.auto.conf'] = (st.files['postgresql.auto.conf'] ?? '').split('\n').filter(l => !l.startsWith('default_transaction_read_only')).join('\n');
      st.live = load();
      return '';
    }
    if (sql.includes('regexp_split_to_table') && sql.includes("current_setting('default_transaction_read_only')") && st.layersFail) throw new Error('FATAL:  sorry, too many clients already');
    if (sql.includes('regexp_split_to_table') && sql.includes("current_setting('default_transaction_read_only')")) {
      const answer = `${ro()}|${fenceLines().length}|${ownerFile()}|${owners()}\n`;
      const hook = st.onLayersRead;
      st.onLayersRead = null;
      hook?.();
      return answer;
    }
    if (sql.includes("current_setting('default_transaction_read_only') || '|' ||")) return `${ro()}|${ownerFile()}\n`;
    if (sql.includes('SELECT pg_reload_conf()')) { st.live = load(); return ''; }
    if (sql.includes('rolsuper')) return 'true\n';
    if (sql.includes('FROM pg_database WHERE datname')) return '1\n';
    if (sql.includes('pg_control_system()')) return `${st.identity}\n`;
    if (sql.includes('pg_is_in_recovery()')) return `${st.inRecovery}\n`;
    return '';
  };
  const execFile = (_cmd: string, args: string[], optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (err: Error | null, stdout: string, stderr: string) => void;
    const done = (ok: boolean, out = '', err = '') => setTimeout(() => (ok ? cb(null, out, '') : cb(Object.assign(new Error(err || 'failed'), { code: 1 }), out, err || 'failed')), 1);
    const line = args.join(' ');
    void (async () => {
      if (args[0] === 'inspect' && line.includes('{{.State.Running}}')) {
        if (st.running === null) return done(false, '', 'Cannot connect to the Docker daemon');
        if (line.includes('{{.State.Restarting}}')) return done(true, `${st.running} ${st.running && st.restarting}\n`);
        return done(true, st.running ? 'true\n' : 'false\n');
      }
      if (args[0] === 'stop' && args[args.length - 1] === 'bot-a-postgres') {
        st.log.push('stop');
        if (st.stopFails) return done(false, '', 'Error response from daemon: cannot stop container: bot-a-postgres: permission denied');
        st.running = false;
        st.live = { readOnly: false, hba: false };
        return done(true, 'bot-a-postgres\n');
      }
      if (args[0] === 'volume' && args[1] === 'inspect') {
        if (args[args.length - 1].endsWith('-replica-data')) return done(false, '', 'Error: No such volume');
        return st.volume === 'exists' ? done(true, '[]') : done(false, '', st.volume === 'absent' ? 'Error: No such volume' : 'daemon down');
      }
      if (args[0] === 'run' && args.includes('--entrypoint') && line.includes(':/pgdata')) {
        const isStartFence = args[args.length - 1].includes('PG_VERSION');
        const script = `${isStartFence && st.undoFails ? `mv() { case "$2" in *.prefence) echo 'mv: cannot move: Read-only file system' >&2; return 1;; esac; command mv "$@"; }; ` : ''}${args[args.length - 1]}`;
        if (isStartFence) st.log.push(`fence-written(running=${st.running})`);
        if (isStartFence && st.fenceWriteFails) return done(false, '', 'mv: cannot move: No space left on device');
        try { return done(true, await runScript(script, '/pgdata')); } catch (err) { return done(false, String((err as { stdout?: unknown }).stdout ?? ''), String((err as { stderr?: unknown }).stderr ?? err)); }
      }
      if (args[0] === 'exec' && args.includes('pg_isready')) {
        st.log.push(`ready:${st.live.readOnly && st.live.hba ? 'fenced' : 'OPEN'}`);
        return done(st.running === true && !st.readyFails, '', 'no response');
      }
      if (args[0] === 'exec' && args[1] === '-u' && args[2] === 'root' && args.includes('sh')) {
        if (st.running !== true) return done(false, '', `Error: container ${args[3]} is not running`);
        try { return done(true, await runScript(args[args.length - 1], PGDATA)); } catch (err) { return done(false, '', String((err as { stderr?: unknown }).stderr ?? err)); }
      }
      if (args[0] === 'exec' && args.includes('psql') && container(args) === 'bot-a-postgres') {
        if (st.running !== true) return done(false, '', 'Error: container bot-a-postgres is not running');
        if (st.restarting) return done(false, '', 'Error response from daemon: Container bot-a-postgres is restarting, wait until the container is running');
        if (args.includes('127.0.0.1') && args.includes('-w')) {
          st.log.push('tcp-probe');
          if (st.tcpInconclusive > 0) {
            st.tcpInconclusive--;
            return done(false, '', 'psql: error: connection to server at "127.0.0.1", port 5432 failed: timeout expired');
          }
          if (st.live.hba) return done(false, '', 'psql: error: FATAL:  pg_hba.conf rejects connection for host "127.0.0.1"');
          return st.tcpDenial === null ? done(true, '1\n') : done(false, '', st.tcpDenial);
        }
        st.log.push(`sql:${st.live.readOnly && st.live.hba ? 'fenced' : 'OPEN'}`);
        try { return done(true, answerSql(line)); } catch (err) { return done(false, '', String((err as Error).message)); }
      }
      return done(true, '');
    })();
  };
  const exec = (command: string, opts: any, cb?: any) => {
    const back = typeof opts === 'function' ? opts : cb;
    const up = /^docker compose -f "[^"]+" -p "[^"]+" up -d( --no-recreate)? fleet-postgres$/.exec(command);
    if (up) {
      st.log.push(up[1] ? 'up --no-recreate' : 'up');
      if (st.upFails) return setTimeout(() => back(Object.assign(new Error('Error response from daemon: no space left on device'), { code: 1 })), 1);
      if (st.running !== true) {
        st.running = true;
        st.live = st.startIgnoresFiles ? { readOnly: false, hba: false } : load();
      }
      return setTimeout(() => back(null, { stdout: '', stderr: '' }), 1);
    }
    const ready = /^docker exec "[^"]+" pg_isready /.exec(command);
    if (ready) {
      if (st.restarting) {
        st.restarting = false;
        st.live = st.startIgnoresFiles ? { readOnly: false, hba: false } : st.restartBeforeHba ? { readOnly: load().readOnly, hba: false } : load();
      }
      st.log.push(`ready:${st.live.readOnly && st.live.hba ? 'fenced' : 'OPEN'}`);
      return setTimeout(() => (st.running === true && !st.readyFails ? back(null, { stdout: '', stderr: '' }) : back(Object.assign(new Error('no response'), { code: 1 }))), 1);
    }
    return setTimeout(() => back(null, { stdout: '', stderr: '' }), 1);
  };
  const spawn = (_cmd: string, args: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.resume();
    child.kill = () => true;
    const isDump = args.includes('pg_dump');
    if (isDump) st.log.push(`dump:${st.live.readOnly && st.live.hba ? 'fenced' : 'OPEN'}`);
    const code = isDump && st.dumpFails ? 1 : 0;
    setTimeout(() => {
      child.stdout.end(isDump && !st.dumpFails ? 'dump' : args.includes('SELECT pg_is_in_recovery()') ? 'f\n' : args.includes('IDENTIFY_SYSTEM') ? '7001|3|0/3000000|\n' : '');
      child.stderr.end(code ? 'pg_dump: error: connection lost' : '');
      setTimeout(() => child.emit('close', code), 5);
    }, 5);
    return child;
  };
  const execFileSync = (cmd: string, args: string[], opts: any) => {
    if (cmd === 'docker' && args[0] === 'volume' && args[1] === 'inspect' && args[args.length - 1].endsWith('-fleet-postgres-replica-data')) throw new Error('Error: No such volume');
    return real.execFileSync(cmd, args, opts);
  };
  const fakeExecFile = (await import('./restore-fake')).withRestoreFakes(execFile as any);
  const heldSpawn = (await import('./dump-fake')).withDumpHolder((await import('./restore-fake')).withTocFake(spawn as any));
  return { ...real, execFile: fakeExecFile, execFileSync, exec, spawn: heldSpawn, default: { ...real, execFile: fakeExecFile, execFileSync, exec, spawn: heldSpawn } };
});

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import * as fleetBackup from '../../src/instance/fleetBackup';
import * as fleetReplication from '../../src/instance/fleetReplication';
import * as fleetSwitch from '../../src/instance/fleetSwitch';
import { decommissionFleetDb } from '../../src/instance/fleetReplica';
import { certSource } from '../../src/instance/fleetJoin';
import { fixtureCert } from './join-fake';
import { MAINTAINED, OFF } from './restore-fake';
import * as dbLogin from '../../src/instance/dbLogin';
import { runMaintenanceOrder } from '../../src/instance/maintenance';
import { HAND_LIFT, NEEDS_RUNNING } from '../../src/instance/fleetBackupGuards';
import * as dockerClient from '../../src/docker/dockerClient';

const REGISTRY = path.join(tmp.dir, 'instances.json');
const DUMPS = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
const COMPOSE = path.join(tmp.dir, 'bots', 'a', 'docker-compose.yml');
const primary = { containerName: 'bot-a-postgres', user: 'app', db: 'app', volume: 'bot-a-pgdata' };
const MANAGED_HBA = 'local all all trust\nhost all all 127.0.0.1/32 trust\nhost all all all scram-sha-256\n';
const AUTO = '# Do not edit this file manually!\n# It will be overwritten by the ALTER SYSTEM command.\n';
const OWNER = 'decommission:1796000000000';

let provisions = 0;
let generations = 0;

// The lanes' shell scripts run through sh on a temp folder, several per row; a busy Windows desktop takes seconds each.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  certSource.fetch = fixtureCert;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  provisions = 0;
  generations = 0;
  vi.spyOn(fleetReplication, 'provisionManagedRoles').mockImplementation(async () => { provisions++; return { ok: true, wrote: [] }; });
  vi.spyOn(fleetSwitch, 'ensureMainGeneration').mockImplementation(async () => { generations++; return { kind: 'written' } as any; });
  Object.assign(st, {
    log: [], files: { PG_VERSION: '16\n', 'pg_hba.conf': MANAGED_HBA, 'postgresql.auto.conf': AUTO }, running: false, volume: 'exists',
    live: { readOnly: false, hba: false }, fenceWriteFails: false, upFails: false, readyFails: false, settingsFail: false, dumpFails: false, retireFails: false, identity: '7001|2',
    startIgnoresFiles: false, restarting: false, undoFails: false, mounts: ['volume bot-a-pgdata'], tcpInconclusive: 0, layersFail: false,
    tcpDenial: null, restartBeforeHba: false, stopFails: false, inRecovery: '', onLayersRead: null,
  });
  fs.rmSync(DUMPS, { recursive: true, force: true });
  fs.mkdirSync(DUMPS, { recursive: true });
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {
    a: { id: 'a', sanitizedName: 'bot-a', displayName: 'a', status: 'stopped', sourceUrl: 'https://example.invalid/fake/app', ...MAINTAINED, fleetDb: primary, fleetBackup: { enabled: false, hour: 4, keep: 7 } },
  } }, null, 2));
  fs.mkdirSync(path.dirname(COMPOSE), { recursive: true });
  fs.writeFileSync(COMPOSE, 'services:\n  app:\n    image: app\n  fleet-postgres:\n    image: postgres:16-alpine\n    container_name: bot-a-postgres\n');
});
afterAll(() => { vi.restoreAllMocks(); fs.rmSync(tmp.dir, { recursive: true, force: true }); });

const FENCE_LINE = 'host all all all reject # smdb-fence-owner=decommission:1796000000000 # smdb-write-fence\n';
const utc = (at: string) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const savedEntries = () => JSON.parse(fs.readFileSync(REGISTRY, 'utf8')).instances.a.fleetFenceStuck as Record<string, { text: string; at: string; source: string; db: unknown }> | undefined;
const editRecord = (change: (a: Record<string, any>) => void) => {
  const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
  change(reg.instances.a);
  fs.writeFileSync(REGISTRY, JSON.stringify(reg, null, 2));
};

/** A fresh module graph over the same registry file, as a manager restart is; the scheduler's tick is run by hand. */
async function restartManager(before?: (cm: typeof containerManager) => void) {
  vi.resetModules();
  const fb = await import('../../src/instance/fleetBackup');
  before?.(await import('../../src/docker/containerManager'));
  let tick: () => void = () => {};
  const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => { tick = fn; return 0; }) as unknown as typeof setInterval);
  fb.startFleetBackupScheduler();
  spy.mockRestore();
  fb.stopFleetBackupScheduler();
  const runTick = async () => {
    await pollUntil(() => !fb.isTickRunning());
    tick();
    await pollUntil(() => !fb.isTickRunning());
  };
  return { fb, runTick };
}

/** Decommission's start fails after the fence is written into the volume: a kept 'volume' fence on a stopped database. */
async function keptVolumeFence(): Promise<string> {
  st.upFails = true;
  const r = await decommissionFleetDb('a');
  expect(r.success).toBe(false);
  expect(st.running).toBe(false);
  const text = fleetBackup.getFleetFenceStuck('a');
  expect(text).toMatch(/^Whenever the database runs from the volume bot-a-pgdata, it is READ-ONLY and refuses every connection but the manager's/);
  return text!;
}

describe('NM67 (1) a stuck fence warning survives a manager restart', () => {
  it('R1: the warning is saved in the instance record, and after a restart it says what the manager last found and when, while the database stays stopped', async () => {
    const before = await keptVolumeFence();
    const entry = savedEntries()?.['bot-a-postgres'];
    expect(entry?.text).toBe(before);
    expect(entry?.db).toEqual(primary);
    expect(entry?.source).toBe('left');
    expect(Number.isFinite(Date.parse(entry!.at))).toBe(true);
    const { fb, runTick } = await restartManager();
    await new Promise(r => setTimeout(r, 50));
    const carried = `The manager left this write fence at ${utc(entry!.at)} and has not read the database since it restarted (it reads it again once the database runs): ${before}`;
    expect(fb.getFleetFenceStuck('a')).toBe(carried);
    await runTick();
    expect(fb.getFleetFenceStuck('a')).toBe(carried);
  });

  it("R2: once the database runs, the tick's fresh read replaces the saved warning; a lift removes it from the record, and a restart shows none", async () => {
    await keptVolumeFence();
    const owner = (st.files['smdb-fence-owner'] ?? '').trim();
    expect(owner).toMatch(/^decommission:\d+$/);
    const { fb, runTick } = await restartManager();
    st.upFails = false;
    st.running = true;
    st.live = { readOnly: true, hba: true };
    await runTick();
    const fresh = fb.getFleetFenceStuck('a');
    expect(fresh).toMatch(/^The database refuses every connection but the manager's and is READ-ONLY, so the bot cannot reach it \(a write fence was not lifted\); its pg_hba lines are saved in pg_hba\.conf, so a restart keeps it on; it belongs to a decommission \(started /);
    expect(savedEntries()?.['bot-a-postgres']?.text).toBe(fresh);
    expect(await fb.liftLaneFence('a', primary, owner, 'a decommission', 'running the decommission again retries the lift')).toBe('');
    expect(fb.getFleetFenceStuck('a')).toBeNull();
    expect(savedEntries()).toBeUndefined();
    const again = await restartManager();
    await new Promise(r => setTimeout(r, 50));
    expect(again.fb.getFleetFenceStuck('a')).toBeNull();
  });

  it('R6: a warning a read set says after a restart that the manager found the fence, at the time of that read; the ticks between do not rewrite it', async () => {
    await keptVolumeFence();
    const first = await restartManager();
    st.upFails = false;
    st.running = true;
    st.live = { readOnly: true, hba: true };
    await first.runTick();
    const fresh = first.fb.getFleetFenceStuck('a')!;
    const saved = savedEntries()!['bot-a-postgres'];
    expect(saved.source).toBe('read');
    await new Promise(r => setTimeout(r, 20));
    await first.runTick();
    expect(savedEntries()!['bot-a-postgres']).toEqual(saved);
    st.running = false;
    st.live = { readOnly: false, hba: false };
    const second = await restartManager();
    await new Promise(r => setTimeout(r, 50));
    expect(second.fb.getFleetFenceStuck('a')).toBe(`The manager found this write fence at ${utc(saved.at)} and has not read the database since it restarted (it reads it again once the database runs): ${fresh}`);
  });
});

describe("NM67 (1b) a carried warning on a running database the manager cannot read says it can't confirm the fence", () => {
  it('R7: the fence read fails, or the database belongs to a new start whose checks have not passed', async () => {
    const before = await keptVolumeFence();
    const at = savedEntries()!['bot-a-postgres'].at;
    const since = `The manager left this write fence at ${utc(at)} and has not read the database since it restarted`;
    const first = await restartManager();
    st.upFails = false;
    st.running = true;
    st.live = { readOnly: true, hba: true };
    st.layersFail = true;
    await first.runTick();
    expect(first.fb.getFleetFenceStuck('a')).toBe(`${since}. The database runs, but the manager can't confirm whether the fence still stands: its fence settings could not be read. The warning it saved: ${before}`);
    st.running = false;
    await first.runTick();
    expect(first.fb.getFleetFenceStuck('a')).toBe(`${since} (it reads it again once the database runs): ${before}`);
    st.layersFail = false;
    st.running = true;
    editRecord(a => {
      a.keptOp = { op: 'new-start', set: 's1', stamp: 'x', startedAt: '2026-12-01T00:00:00.000Z', parts: ['db'], dataDir: '', outDir: '', inDir: '', newVolume: 'bot-a-pgdata', offMessage: '', sharers: [], step: 'db-in' };
    });
    const second = await restartManager();
    await second.runTick();
    expect(second.fb.getFleetFenceStuck('a')).toBe(`${since}. ${UNCHECKED} ${before}`);
  });

  it('R13: a stopped database of a new start whose checks have not passed: the text says the regular check does not read it, not that it reads it once the database runs', async () => {
    const before = await keptVolumeFence();
    const at = savedEntries()!['bot-a-postgres'].at;
    editRecord(a => {
      a.keptOp = { op: 'new-start', set: 's1', stamp: 'x', startedAt: '2026-12-01T00:00:00.000Z', parts: ['db'], dataDir: '', outDir: '', inDir: '', newVolume: 'bot-a-pgdata', offMessage: '', sharers: [], step: 'db-in' };
    });
    const { fb, runTick } = await restartManager();
    await runTick();
    expect(st.running).toBe(false);
    expect(fb.getFleetFenceStuck('a')).toBe(`The manager left this write fence at ${utc(at)} and has not read the database since it restarted. ${UNCHECKED} ${before}`);
  });
});

describe('NM67 (1g) round four: the text at load, a start that finds no fence, a removal at load, a registry that reads again', () => {
  const errors = () => vi.mocked(console.error).mock.calls.map(c => String(c[0]));

  it('R18: a warning loaded for a new start whose checks have not passed says so before any tick', async () => {
    const before = await keptVolumeFence();
    const at = savedEntries()!['bot-a-postgres'].at;
    editRecord(a => {
      a.keptOp = { op: 'new-start', set: 's1', stamp: 'x', startedAt: '2026-12-01T00:00:00.000Z', parts: ['db'], dataDir: '', outDir: '', inDir: '', newVolume: 'bot-a-pgdata', offMessage: '', sharers: [], step: 'db-in' };
    });
    const { fb } = await restartManager();
    expect(fb.getFleetFenceStuck('a')).toBe(`The manager left this write fence at ${utc(at)} and has not read the database since it restarted. ${UNCHECKED} ${before}`);
  });

  it("R19: a warning set in this run goes when a start's read finds the fence lifted by hand", async () => {
    const { fb } = await restartManager();
    st.running = true;
    fb.keptLaneFence('a', primary, 'a decommission', 'run it again');
    expect(fb.getFleetFenceStuck('a')).toMatch(/^The database is READ-ONLY and refuses every connection but the manager's/);
    expect(savedEntries()?.['bot-a-postgres']).toBeDefined();
    st.live = { readOnly: false, hba: false };
    expect(await fb.fenceStartWarning('a')).toBeNull();
    expect(fb.getFleetFenceStuck('a')).toBeNull();
    expect(savedEntries()).toBeUndefined();
  });

  it('R20: a saved entry that cannot be removed at load is logged as dropped again at the next start', async () => {
    editRecord(a => { a.fleetFenceStuck = { 'bot-z-postgres': { text: 'x', at: '2026-12-01T00:00:00.000Z', source: 'left', db: { ...primary, containerName: 'bot-z-postgres' } } }; });
    let save: { mockRestore: () => void } | undefined;
    const { fb } = await restartManager(cm => {
      save = vi.spyOn(cm, 'updateInstanceFleetFenceStuck').mockImplementation(() => { throw new Error('disk full'); });
    });
    save?.mockRestore();
    expect(fb.getFleetFenceStuck('a')).toBeNull();
    expect(errors()).toContain('[FleetBackup] a: the write fence warning of bot-z-postgres could not be removed from the instance registry; the manager drops it again at its next start (disk full)');
  });

  it('R21: warnings the start could not load over a broken registry load at the first tick after it reads again', async () => {
    const before = await keptVolumeFence();
    const at = savedEntries()!['bot-a-postgres'].at;
    const good = fs.readFileSync(REGISTRY, 'utf8');
    fs.writeFileSync(REGISTRY, '{"instances": {"a": ');
    const { fb, runTick } = await restartManager();
    expect(fb.getFleetFenceStuck('a')).toBeNull();
    await runTick();
    expect(fb.getFleetFenceStuck('a')).toBeNull();
    fs.writeFileSync(REGISTRY, good);
    await runTick();
    expect(fb.getFleetFenceStuck('a')).toBe(`The manager left this write fence at ${utc(at)} and has not read the database since it restarted (it reads it again once the database runs): ${before}`);
  });
});

const UNCHECKED = "It can't confirm whether the fence still stands: its regular check does not read this bot's databases until the database of the bot's new start passes its start checks. The warning it saved:";

describe("NM67 (1d) a start's fence read updates a carried warning as the tick's read does", () => {
  it('R11: a read that fails says it cannot confirm, a read that finds the fence replaces the warning, a read that finds none clears it', async () => {
    const before = await keptVolumeFence();
    const at = savedEntries()!['bot-a-postgres'].at;
    const first = await restartManager();
    st.upFails = false;
    st.running = true;
    st.live = { readOnly: true, hba: true };
    st.layersFail = true;
    expect(await first.fb.fenceStartWarning('a')).toMatch(/^The manager can't confirm the database has no write fence on it/);
    expect(first.fb.getFleetFenceStuck('a')).toBe(`The manager left this write fence at ${utc(at)} and has not read the database since it restarted. The database runs, but the manager can't confirm whether the fence still stands: its fence settings could not be read. The warning it saved: ${before}`);
    st.layersFail = false;
    expect(await first.fb.fenceStartWarning('a')).toMatch(/^The database refuses every connection but the manager's and is READ-ONLY, so the bot cannot reach it: the pg_hba lines of a write fence/);
    const fresh = first.fb.getFleetFenceStuck('a');
    expect(fresh).toMatch(/^The database refuses every connection but the manager's and is READ-ONLY, so the bot cannot reach it \(a write fence was not lifted\); its pg_hba lines are saved in pg_hba\.conf/);
    expect(savedEntries()!['bot-a-postgres']).toMatchObject({ text: fresh, source: 'read' });
    const second = await restartManager();
    await new Promise(r => setTimeout(r, 50));
    expect(second.fb.getFleetFenceStuck('a')).toMatch(/^The manager found this write fence at /);
    st.files['pg_hba.conf'] = MANAGED_HBA;
    st.files['postgresql.auto.conf'] = AUTO;
    delete st.files['smdb-fence-owner'];
    st.live = { readOnly: false, hba: false };
    expect(await second.fb.fenceStartWarning('a')).toBeNull();
    expect(second.fb.getFleetFenceStuck('a')).toBeNull();
    expect(savedEntries()).toBeUndefined();
  });

  it("R12: after a restart, a Running order that starts the stopped database shows the fence it read, and the badge says the same read, not the saved one", async () => {
    await keptVolumeFence();
    const { fb } = await restartManager();
    const cm = await import('../../src/docker/containerManager');
    const dl = await import('../../src/instance/dbLogin');
    const { runMaintenanceOrder: order } = await import('../../src/instance/maintenance');
    st.upFails = false;
    const made = [
      vi.spyOn(dl, 'sidecarRunning').mockImplementation(async () => st.running === true),
      vi.spyOn(dl, 'ensureManagerDbRole').mockImplementation(async () => ({ ok: true }) as any),
      vi.spyOn(dl, 'readBotLogin').mockImplementation(async () => ({ ok: true, login: { canLogin: true, inRecovery: false, sessions: 0 } }) as any),
      vi.spyOn(dl, 'openBotLogin').mockImplementation(async () => ({ ok: true }) as any),
      vi.spyOn(cm, 'appContainerRunning').mockImplementation(async () => false),
      vi.spyOn(cm, 'startFleetDbSidecar').mockImplementation(async () => {
        st.running = true;
        st.live = { readOnly: true, hba: true };
        return { success: true };
      }),
    ];
    try {
      expect(fb.getFleetFenceStuck('a')).toMatch(/^The manager left this write fence at /);
      const r = await order('a', 'running', '');
      expect(r.text).toContain("The database refuses every connection but the manager's and is READ-ONLY, so the bot cannot reach it: the pg_hba lines of a write fence");
      const badge = fb.getFleetFenceStuck('a');
      expect(badge).toMatch(/^The database refuses every connection but the manager's and is READ-ONLY, so the bot cannot reach it \(a write fence was not lifted\)/);
      expect(savedEntries()!['bot-a-postgres'].source).toBe('read');
    } finally {
      for (const s of made) s.mockRestore();
    }
  });
});

describe("NM67 (1e) a warning whose fence the manager may have left says so after a restart", () => {
  it("R14: a start fence whose undo failed is carried as 'may have left'", async () => {
    delete st.files['pg_hba.conf'];
    st.undoFails = true;
    expect((await decommissionFleetDb('a')).success).toBe(false);
    const undo = savedEntries()!['bot-a-postgres'];
    expect(undo.source).toBe('may-have-left');
    const first = await restartManager();
    await new Promise(r => setTimeout(r, 50));
    expect(first.fb.getFleetFenceStuck('a')).toBe(`The manager may have left this write fence at ${utc(undo.at)} and has not read the database since it restarted (it reads it again once the database runs): ${undo.text}`);
    expect(undo.text).toMatch(/^The database may be READ-ONLY or refuse the bot's connections whenever it runs from the volume bot-a-pgdata: /);
  });

  it("R14b: a lift that cannot tell whether the volume exists is carried as 'may have left'", async () => {
    st.running = false;
    st.volume = 'unknown';
    const second = await restartManager();
    await new Promise(r => setTimeout(r, 50));
    await second.fb.liftLaneFence('a', primary, OWNER, 'a decommission', 'running the decommission again retries the lift');
    const lift = savedEntries()!['bot-a-postgres'];
    expect(lift.text).toMatch(/^This manager can't confirm whether the database is still READ-ONLY/);
    expect(lift.source).toBe('may-have-left');
    const third = await restartManager();
    await new Promise(r => setTimeout(r, 50));
    expect(third.fb.getFleetFenceStuck('a')).toBe(`The manager may have left this write fence at ${utc(lift.at)} and has not read the database since it restarted (it reads it again once the database runs): ${lift.text}`);
  });
});

describe('NM67 (1f) a clear over a broken registry, and the reprobe around a registry or a lane that changes', () => {
  const errors = () => vi.mocked(console.error).mock.calls.map(c => String(c[0]));
  const removalLine = (l: string) => l.includes('could not be removed from the instance registry');

  it('R15: with instances.json broken, a lift that clears a database with no warning logs nothing', async () => {
    const { fb } = await restartManager();
    await new Promise(r => setTimeout(r, 50));
    st.volume = 'absent';
    fs.writeFileSync(REGISTRY, '{"instances": {"a": ');
    expect(await fb.liftLaneFence('a', primary, OWNER, 'a decommission', 'run it again')).toMatch(/^; the database volume bot-a-pgdata is/);
    expect(errors().filter(removalLine)).toEqual([]);
  });

  it('R15b: a saved warning that a lift clears over a broken registry is logged as not removed', async () => {
    await keptVolumeFence();
    st.volume = 'absent';
    fs.writeFileSync(REGISTRY, '{"instances": {"a": ');
    expect(await fleetBackup.liftLaneFence('a', primary, OWNER, 'a decommission', 'run it again')).toMatch(/^; the database volume bot-a-pgdata is/);
    expect(fleetBackup.getFleetFenceStuck('a')).toBeNull();
    expect(errors().filter(removalLine)).toHaveLength(1);
  });

  it('R16: the reprobe keeps the warnings while the registry cannot be read', async () => {
    const before = await keptVolumeFence();
    const { fb, runTick } = await restartManager();
    const cm = await import('../../src/docker/containerManager');
    const carried = fb.getFleetFenceStuck('a');
    expect(carried).toContain(before);
    const good = fs.readFileSync(REGISTRY, 'utf8');
    // The scheduler's interval asks first, then the tick: the file breaks after the tick's check passed.
    const fault = vi.spyOn(cm, 'registryFault').mockImplementationOnce(() => null).mockImplementationOnce(() => {
      fs.writeFileSync(REGISTRY, '{"instances": {"a": ');
      return null;
    });
    try {
      await runTick();
    } finally {
      fault.mockRestore();
      fs.writeFileSync(REGISTRY, good);
    }
    expect(fb.getFleetFenceStuck('a')).toBe(carried);
  });

  it('R17: a fence read that a lane outran does not clear the warning the lane set during the read', async () => {
    const second = await restartManager();
    st.upFails = false;
    st.running = true;
    st.files['pg_hba.conf'] = MANAGED_HBA;
    st.files['postgresql.auto.conf'] = AUTO;
    delete st.files['smdb-fence-owner'];
    st.live = { readOnly: false, hba: false };
    second.fb.keptLaneFence('a', primary, 'a decommission', 'run it again');
    expect(second.fb.getFleetFenceStuck('a')).toMatch(/^The database is READ-ONLY and refuses every connection but the manager's/);
    let lane = '';
    st.onLayersRead = () => {
      lane = second.fb.keptLaneFence('a', primary, 'a re-seed', 'run it again');
    };
    await second.runTick();
    expect(lane).not.toBe('');
    expect(second.fb.getFleetFenceStuck('a')).toBe("The database is READ-ONLY and refuses every connection but the manager's, so the bot cannot reach it: a re-seed stopped and left its write fence on; run it again");
    expect(savedEntries()?.['bot-a-postgres']?.text).toBe(second.fb.getFleetFenceStuck('a'));
  });
});

describe('NM67 (1c) saves that do not land, and saved entries that are not whole', () => {
  it('R8: a warning for a bot the registry does not list, or over a registry that cannot be read, is logged as not saved; the restore notice save throws the same way', async () => {
    const errors = () => vi.mocked(console.error).mock.calls.map(c => String(c[0]));
    fleetBackup.keptLaneFence('zz', primary, 'a decommission', 'run it again', true);
    expect(errors()).toContain('[FleetBackup] zz: the write fence warning of bot-a-postgres could not be saved, so a manager restart drops it (the bot zz is not in the instance registry, so nothing was saved)');
    const notice = { file: 'f.dump', text: 'restore failed', at: '2026-12-01T00:00:00.000Z', doubt: false };
    expect(() => containerManager.updateInstanceFleetRestoreError('zz', notice)).toThrow('the bot zz is not in the instance registry, so nothing was saved');
    fs.writeFileSync(REGISTRY, '{"instances": {"a": ');
    fleetBackup.keptLaneFence('a', primary, 'a decommission', 'run it again', true);
    expect(errors().some(l => l.startsWith('[FleetBackup] a: the write fence warning of bot-a-postgres could not be saved, so a manager restart drops it (The instance registry (instances.json) cannot be read, so nothing was saved'))).toBe(true);
    expect(() => containerManager.updateInstanceFleetRestoreError('a', notice)).toThrow(/^The instance registry \(instances\.json\) cannot be read/);
    expect(() => containerManager.updateInstanceFleetRestoreError('a', null)).toThrow(/^The instance registry \(instances\.json\) cannot be read/);
  });

  it('R9: a saved entry whose database is not the one it is filed under, or whose fields are not text, is dropped from the record and logged', async () => {
    const errors = () => vi.mocked(console.error).mock.calls.map(c => String(c[0]));
    const dropped = '[FleetBackup] a: the saved write fence warning of bot-a-postgres was dropped: it is not a whole warning for that database';
    const good = { text: 'The database is READ-ONLY', at: '2026-12-01T00:00:00.000Z', source: 'left', db: primary };
    for (const bad of [{ ...good, db: { ...primary, containerName: 'bot-b-postgres' } }, { ...good, db: { ...primary, user: 7 } }, { ...good, source: 'guess' }]) {
      vi.mocked(console.error).mockClear();
      editRecord(a => { a.fleetFenceStuck = { 'bot-a-postgres': bad }; });
      const { fb } = await restartManager();
      expect(fb.getFleetFenceStuck('a')).toBeNull();
      expect(savedEntries()).toBeUndefined();
      expect(errors()).toContain(dropped);
    }
    editRecord(a => { a.fleetFenceStuck = { 'bot-a-postgres': good }; });
    const { fb } = await restartManager();
    expect(fb.getFleetFenceStuck('a')).toBe('The manager left this write fence at 2026-12-01 00:00 UTC and has not read the database since it restarted (it reads it again once the database runs): The database is READ-ONLY');
  });
});

describe("NM67 (2b) a migration's leftover lines: the remedy says the database must run", () => {
  it('R10: the hand removal of a migrate owner\'s lines says to start a stopped database first', async () => {
    st.running = true;
    st.files['pg_hba.conf'] = `host all all all reject # smdb-fence-owner=migrate:1796000000000 # smdb-write-fence\n${MANAGED_HBA}`;
    st.live = { readOnly: false, hba: true };
    const w = await fleetBackup.fenceStartWarning('a');
    expect(w).toContain(`or remove the lines ending in # smdb-write-fence from pg_hba.conf by hand, then run SELECT pg_reload_conf(); ${NEEDS_RUNNING}`);
    expect(w!.endsWith(NEEDS_RUNNING)).toBe(true);
  });
});

describe("NM67 (2) the hand lift says the database must run", () => {
  it("R3: HAND_LIFT says to start a stopped database first, and the kept 'volume' clause says a restore starts it", async () => {
    expect(HAND_LIFT.endsWith('; these commands need the database container running, so start the database first when it is stopped')).toBe(true);
    const text = await keptVolumeFence();
    expect(text).toContain('so start the database first when it is stopped; a restore of a dump with the bot in Maintenance or Off also lifts the fence when it ends');
    expect(text.endsWith(". A restore starts the database itself")).toBe(true);
  });
});

describe("NM67 (3) a maintenance order's start shows the fence warning", () => {
  const spies = () => [
    vi.spyOn(dbLogin, 'sidecarRunning').mockImplementation(async () => st.running === true),
    vi.spyOn(dbLogin, 'ensureManagerDbRole').mockImplementation(async () => ({ ok: true }) as any),
    vi.spyOn(dbLogin, 'readBotLogin').mockImplementation(async () => ({ ok: true, login: { canLogin: true, inRecovery: false, sessions: 0 } }) as any),
    vi.spyOn(dbLogin, 'openBotLogin').mockImplementation(async () => ({ ok: true }) as any),
    vi.spyOn(containerManager, 'appContainerRunning').mockImplementation(async () => false),
    vi.spyOn(containerManager, 'startFleetDbSidecar').mockImplementation(async () => {
      st.running = true;
      st.live = { readOnly: false, hba: true };
      return { success: true };
    }),
  ];
  const occurrences = (text: string, part: string) => text.split(part).length - 1;

  it('R4: Running starts the stopped database, and the order text carries the Start warning about the pg_hba lines still on it', async () => {
    st.files['pg_hba.conf'] = `${FENCE_LINE}${MANAGED_HBA}`;
    const made = spies();
    try {
      const r = await runMaintenanceOrder('a', 'running', '');
      const warning = await fleetBackup.fenceStartWarning('a');
      expect(warning).toMatch(/^The database refuses every connection but the manager's, so the bot cannot reach it: the pg_hba lines of a write fence/);
      expect(occurrences(r.text, warning!)).toBe(1);
    } finally {
      for (const s of made) s.mockRestore();
    }
  });

  it("R5: from Off the order also starts the bot for real: the bot start's fence read replaces the database start's read, so only the newest shows", async () => {
    st.files['pg_hba.conf'] = `${FENCE_LINE}${MANAGED_HBA}`;
    editRecord(a => Object.assign(a, OFF, { sourceType: 'docker-image', imageRef: 'example/app:1' }));
    const made = spies();
    const dbUp = vi.spyOn(containerManager, 'startFleetDbSidecar').mockImplementation(async () => {
      st.running = true;
      st.live = { readOnly: false, hba: true };
      st.layersFail = true;
      return { success: true };
    });
    const up = vi.spyOn(dockerClient, 'composeUp').mockImplementation(async () => { st.layersFail = false; });
    const verify = vi.spyOn(dockerClient, 'verifyComposeProjectRunning').mockImplementation(async () => ({ allRunning: true, problems: [] }));
    const listed = vi.spyOn(dockerClient, 'listBotContainers').mockImplementation(async () => []);
    const mode = process.env.DEPLOYMENT_MODE;
    process.env.DEPLOYMENT_MODE = 'docker';
    try {
      const r = await runMaintenanceOrder('a', 'running', '');
      expect(up).toHaveBeenCalled();
      const warning = (await fleetBackup.fenceStartWarning('a'))!;
      expect(warning).toMatch(/^The database refuses every connection but the manager's, so the bot cannot reach it: the pg_hba lines of a write fence/);
      expect(occurrences(r.text, warning)).toBe(1);
      expect(r.text).not.toContain("can't confirm the database has no write fence");
    } finally {
      if (mode === undefined) delete process.env.DEPLOYMENT_MODE;
      else process.env.DEPLOYMENT_MODE = mode;
      for (const s of [...made, dbUp, up, verify, listed]) s.mockRestore();
    }
  });
});
