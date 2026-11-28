import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_WAIT_MS } from './wait';

// NM51: review 4 of NM50. The harness is nm50.test.ts's (the real lanes and startFleetDbSidecar over a faked database
// whose data folder is a real temp folder), with a TCP login refused for a reason other than pg_hba, a docker stop of
// the database container, a restart that loads the files part way, and a copy's recovery state.
const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm51-'));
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
    if (sql.includes('regexp_split_to_table') && sql.includes("current_setting('default_transaction_read_only')")) return `${ro()}|${fenceLines().length}|${ownerFile()}|${owners()}\n`;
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
import { MAINTAINED } from './restore-fake';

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
    tcpDenial: null, restartBeforeHba: false, stopFails: false, inRecovery: '',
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

const escaped = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const READ_BACK = "read-only on, owner file 'decommission:1796000000000', pg_hba fence lines of decommission:1796000000000";

/** A running database whose files hold this lane's earlier fence, with the read-only default live and pg_hba not loaded. */
const roLiveHbaUnloaded = () => {
  st.running = true;
  st.files['smdb-fence-owner'] = 'decommission:1';
  st.files['postgresql.auto.conf'] = `${AUTO}default_transaction_read_only = 'on'\n`;
  st.files['pg_hba.conf'] = `host all all all reject # smdb-fence-owner=decommission:1 # smdb-write-fence\n${MANAGED_HBA}`;
  st.live = { readOnly: true, hba: false };
};

/** Runs startFleetDbSidecar with the start's TCP probe deadline cut short. */
const startShortDeadline = async () => {
  const saved = fleetBackup.fenceTiming.startProbeDeadlineMs;
  fleetBackup.fenceTiming.startProbeDeadlineMs = 400;
  try {
    return await containerManager.startFleetDbSidecar('a', { fence: OWNER });
  } finally {
    fleetBackup.fenceTiming.startProbeDeadlineMs = saved;
  }
};

describe('NM51 (a) a restarting container gets the TCP probe', () => {
  it("A1: docker reads it restarting, and its server came up with the read-only default but pg_hba read before the fence lines: the TCP login gets in, so 'files', not 'held'", async () => {
    st.running = true;
    st.restarting = true;
    st.restartBeforeHba = true;
    const r = await containerManager.startFleetDbSidecar('a', { fence: OWNER });
    expect(r).toEqual({
      success: false, fence: 'files',
      error: `the database started, but the write fence written into the volume bot-a-pgdata did not read back in force (${READ_BACK}, but a TCP login was not refused by them), so it was not dumped`,
    });
    expect(st.log.slice(0, 2)).toEqual(['fence-written(running=true)', 'up']);
    expect(st.log).toContain('tcp-probe');
  });

  it("A2: a restarting container whose server loaded both layers: the TCP login is refused, 'held'", async () => {
    st.running = true;
    st.restarting = true;
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: true, fence: 'held' });
    expect(st.log.filter(e => e === 'tcp-probe')).toHaveLength(1);
  });

  it("A3 (the control): a stopped container's start runs no TCP probe", async () => {
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: true, fence: 'held' });
    expect(st.log).not.toContain('tcp-probe');
  });
});

describe('NM51 (b) a container on another volume is stopped unless it was running before', () => {
  const OTHER = "the database started, but the write fence written into the volume bot-a-pgdata did not read back in force (read-only off, owner file 'decommission:1796000000000', pg_hba fence lines of decommission:1796000000000), and docker shows its data folder on volume bot-a-other, not the volume bot-a-pgdata, so it was not dumped";
  const STRIPPED = 'the write fence written into the volume bot-a-pgdata was removed from it again';

  it('B1: a stopped container this start started: it is stopped again by its exact name, and the reply says so', async () => {
    st.startIgnoresFiles = true;
    st.mounts = ['volume bot-a-other'];
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({
      success: false, containerTold: true,
      error: `${OTHER}; the container bot-a-postgres, which this start brought up, was stopped again; ${STRIPPED}`,
    });
    expect(st.log).toContain('stop');
    expect(st.running).toBe(false);
    expect(st.files['pg_hba.conf']).toBe(MANAGED_HBA);
  });

  it('B2 (review 1): a container docker read restarting, which the up recreated on another volume and whose read-back fails: stopped again, and the reply says so', async () => {
    st.running = true;
    st.restarting = true;
    st.startIgnoresFiles = true;
    st.mounts = ['volume bot-a-other'];
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({
      success: false, containerTold: true,
      error: `${OTHER}; the container bot-a-postgres, which this start brought up, was stopped again; ${STRIPPED}`,
    });
    expect(st.log.slice(0, 2)).toEqual(['fence-written(running=true)', 'up']);
    expect(st.log).toContain('stop');
    expect(st.running).toBe(false);
  });

  it('B3: the stop fails: the reply says so and that the container still runs without the fence; no stop is claimed', async () => {
    st.startIgnoresFiles = true;
    st.mounts = ['volume bot-a-other'];
    st.stopFails = true;
    const r = await containerManager.startFleetDbSidecar('a', { fence: OWNER });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/; stopping the container bot-a-postgres, which this start brought up, failed \(.*permission denied\), so it may still run without the write fence; the write fence written into the volume bot-a-pgdata was removed from it again$/);
  });

  it('B4: in the decommission, the reply no longer says the container was left running', async () => {
    st.startIgnoresFiles = true;
    st.mounts = ['volume bot-a-other'];
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/was stopped again; the write fence written into the volume bot-a-pgdata was removed from it again$/);
    expect(r.error).not.toMatch(/left running/);
    expect(st.running).toBe(false);
  });

  it('B5 (review 1): in the decommission, a stop that fails is told once, without the sentence that the container was left running for inspection', async () => {
    st.startIgnoresFiles = true;
    st.mounts = ['volume bot-a-other'];
    st.stopFails = true;
    const r = await decommissionFleetDb('a');
    expect(r.error).toMatch(/so it may still run without the write fence; the write fence written into the volume bot-a-pgdata was removed from it again$/);
    expect(r.error).not.toMatch(/left running/);
  });
});

describe('NM51 (c) a TCP login refused for a reason other than pg_hba counts as open', () => {
  it.each([
    ['a password asked', 'psql: error: connection to server at "127.0.0.1", port 5432 failed: fe_sendauth: no password supplied'],
    ['no dbm_admin role', 'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  role "dbm_admin" does not exist'],
    ['a password refused', 'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  password authentication failed for user "dbm_admin"'],
    ['no pg_hba line for it', 'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  no pg_hba.conf entry for host "127.0.0.1", user "dbm_admin", database "postgres", no encryption'],
  ])("C1: %s: 'files', on the first probe", async (_n, denial) => {
    roLiveHbaUnloaded();
    st.tcpDenial = denial;
    expect(await startShortDeadline()).toEqual({ success: true, fence: 'files' });
    expect(st.log.filter(e => e === 'tcp-probe')).toHaveLength(1);
  });

  it.each([
    ['docker cannot exec', 'Error response from daemon: Container bot-a-postgres is not running'],
    ['too many clients', 'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  sorry, too many clients already'],
  ])("C2: %s stays inconclusive: probed again until the deadline, then 'held'", async (_n, denial) => {
    roLiveHbaUnloaded();
    st.tcpDenial = denial;
    expect(await startShortDeadline()).toEqual({ success: true, fence: 'held' });
    expect(st.log.filter(e => e === 'tcp-probe').length).toBeGreaterThan(1);
  });
});

describe('NM51 (d) the hand lift is true of a fence with only the read-only layer', () => {
  it('D1: a read-only layer no lane owns: the hand lift says what each layer does, not that the fence refuses every TCP connection', async () => {
    const { HAND_LIFT } = await import('../../src/instance/fleetBackupGuards');
    const text = fleetBackup.heldText({ readOnly: true, hba: false, holder: null }, 'a restore');
    expect(text).toMatch(/^the database is READ-ONLY: the read-only layer of the write fence belongs to no lane of this manager/);
    expect(text).toMatch(escaped(`; if nothing should hold it, ${HAND_LIFT}`));
    expect(HAND_LIFT).toMatch(/^lift it by hand from inside the database container \(the fence's pg_hba lines, while they stand, refuse every TCP login except a copy's replication; its read-only layer refuses writes until a session sets READ WRITE\): open psql as dbm_admin over the local socket/);
    expect(HAND_LIFT).not.toMatch(/since the fence refuses every TCP connection/);
  });

  it("D2: a promoted copy found fenced at the manager's start names the hand lift", async () => {
    const { HAND_LIFT } = await import('../../src/instance/fleetBackupGuards');
    const copy = { containerName: 'bot-a-postgres', user: 'app', db: 'app', volume: 'bot-a-pgdata' };
    const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
    delete reg.instances.a.fleetDb;
    reg.instances.a.fleetDbReplica = copy;
    fs.writeFileSync(REGISTRY, JSON.stringify(reg, null, 2));
    st.running = true;
    st.files['postgresql.auto.conf'] = `${AUTO}default_transaction_read_only = 'on'\n`;
    st.live = { readOnly: true, hba: false };
    st.inRecovery = 'f';
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => 0) as unknown as typeof setInterval);
    fleetBackup.startFleetBackupScheduler();
    spy.mockRestore();
    fleetBackup.stopFleetBackupScheduler();
    let text: string | null = null;
    await vi.waitFor(() => { text = fleetBackup.getFleetFenceStuck('a'); expect(text).not.toBeNull(); }, TEST_WAIT_MS);
    expect(text).toBe(`The copy is READ-ONLY: a write fence is on (it belongs to no lane of this manager (a promote by the bot, or a fence set by hand)); this copy is promoted and the Database screen does not re-seed a promoted copy, so ${HAND_LIFT}`);
  });
});

