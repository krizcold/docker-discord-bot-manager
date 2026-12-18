import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil, TEST_WAIT_MS, TIME_SCALE } from './wait';

// NM50: a database a lane starts only to dump it before it destroys it starts under the write fence. The lanes run
// for real (decommission, the stale-primary re-seed of a rejoin), with the real registry and the real
// startFleetDbSidecar; docker and psql are faked by a database whose data folder is a real temp folder the lanes'
// shell scripts run on. The server loads pg_hba.conf, postgresql.auto.conf and the owner file at its start and at a
// reload, as Postgres does, and every connection records whether the fence was in force when it was answered.
const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm50-'));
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
      if (args[0] === 'container' && args[1] === 'inspect' && line.includes('{{.State.Status}}') && args[args.length - 1] === 'bot-a-postgres') {
        if (st.running === null) return done(false, '', 'Cannot connect to the Docker daemon');
        return done(true, st.running ? (st.restarting ? 'restarting\n' : 'running\n') : 'exited\n');
      }
      if (args[0] === 'stop' && args[args.length - 1] === 'bot-a-postgres') {
        st.log.push('stop');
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
          return st.live.hba ? done(false, '', 'psql: error: FATAL:  pg_hba.conf rejects connection for host "127.0.0.1"') : done(true, '1\n');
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
        st.live = load();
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
import { decommissionFleetDb, reseedStalePrimary } from '../../src/instance/fleetReplica';
import { certSource } from '../../src/instance/fleetJoin';
import { runOnDataDir } from './fence-fake';
import { codeFor, fixtureCert } from './join-fake';
import { MAINTAINED } from './restore-fake';

const REGISTRY = path.join(tmp.dir, 'instances.json');
const DUMPS = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
const COMPOSE = path.join(tmp.dir, 'bots', 'a', 'docker-compose.yml');
const primary = { containerName: 'bot-a-postgres', user: 'app', db: 'app', volume: 'bot-a-pgdata' };
const MANAGED_HBA = 'local all all trust\nhost all all 127.0.0.1/32 trust\nhost all all all scram-sha-256\n';
const AUTO = '# Do not edit this file manually!\n# It will be overwritten by the ALTER SYSTEM command.\n';
const OWNER = 'decommission:1796000000000';
const FENCE_STAYS = /the write fence of a decommission stays on, so the database is READ-ONLY and refuses every connection but the manager's, so the bot cannot reach it; running the decommission again takes it over/;
const FENCE_IN_VOLUME = /the write fence of a decommission stays written in the volume bot-a-pgdata: whenever the database runs from it, it is READ-ONLY and refuses every connection but the manager's, so the bot cannot reach it; running the decommission again takes it over/;

let provisions = 0;
let generations = 0;

// The lanes' shell scripts run through sh on a temp folder, several per row; a busy Windows desktop takes seconds each.
const ROW_MS = 30_000 * TIME_SCALE;
vi.setConfig({ testTimeout: ROW_MS });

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

const at = (entry: string) => st.log.indexOf(entry);
/** Every connection after the start was answered with both layers in force, until the lane's own end. */
const connectionsFenced = (until = st.log.length) => st.log.slice(0, until).filter(e => /^(ready|sql|dump):/.test(e));
const fencedFiles = (owner: RegExp) => {
  expect(st.files['smdb-fence-owner']).toMatch(owner);
  expect(st.files['postgresql.auto.conf']).toMatch(/^default_transaction_read_only = 'on'$/m);
  expect(st.files['pg_hba.conf'].split('\n')[0]).toMatch(/^host replication all all reject # smdb-fence-owner=[a-z]+:\d+ # smdb-write-fence$/);
};

describe('NM50 the start fence script against a data folder', () => {
  it('S1: writes the owner file, the read-only default and the same pg_hba lines applyWriteFence writes, with ssl off', async () => {
    const r = await runOnDataDir(fleetBackup.startFenceScript(OWNER, '/pgdata'), '/pgdata', { PG_VERSION: '16\n', 'pg_hba.conf': MANAGED_HBA, 'postgresql.auto.conf': `${AUTO}default_transaction_read_only = 'off'\n` });
    const live = await runOnDataDir(fleetBackup.fenceHbaScript(false, OWNER, '/pgdata/pg_hba.conf'), '/pgdata', { 'pg_hba.conf': MANAGED_HBA });
    expect(r.files['smdb-fence-owner']).toBe(OWNER);
    expect(r.files['postgresql.auto.conf']).toBe(`${AUTO}default_transaction_read_only = 'on'\n`);
    expect(r.files['pg_hba.conf']).toBe(live.files['pg_hba.conf']);
    expect(r.files['pg_hba.conf']).toBe(`host replication all all reject # smdb-fence-owner=${OWNER} # smdb-write-fence\nhost all all all reject # smdb-fence-owner=${OWNER} # smdb-write-fence\n${MANAGED_HBA}`);
    expect(r.chowns).toEqual(expect.arrayContaining(['postgres:postgres /pgdata/smdb-fence-owner.new', 'postgres:postgres /pgdata/postgresql.auto.conf.fence', 'postgres:postgres /pgdata/pg_hba.conf.fence']));
  });

  it("S2: with ssl = 'on' saved by ALTER SYSTEM, the machine logins' replication line comes first, as applyWriteFence writes it", async () => {
    const auto = `${AUTO}ssl = 'on'\n`;
    const r = await runOnDataDir(fleetBackup.startFenceScript(OWNER, '/pgdata'), '/pgdata', { PG_VERSION: '16\n', 'pg_hba.conf': MANAGED_HBA, 'postgresql.auto.conf': auto });
    const live = await runOnDataDir(fleetBackup.fenceHbaScript(true, OWNER, '/pgdata/pg_hba.conf'), '/pgdata', { 'pg_hba.conf': MANAGED_HBA });
    expect(r.files['pg_hba.conf']).toBe(live.files['pg_hba.conf']);
    expect(r.files['pg_hba.conf'].split('\n')[0]).toBe(`hostssl replication +smdb_copies all scram-sha-256 # smdb-fence-owner=${OWNER} # smdb-write-fence`);
    expect(r.files['postgresql.auto.conf']).toBe(`${auto}default_transaction_read_only = 'on'\n`);
  });

  it('S3: an older fence of another lane is replaced, never doubled; a missing auto.conf is made', async () => {
    const old = `host all all all reject # smdb-fence-owner=restore:1 # smdb-write-fence\n${MANAGED_HBA}`;
    const r = await runOnDataDir(fleetBackup.startFenceScript(OWNER, '/pgdata'), '/pgdata', { PG_VERSION: '16\n', 'pg_hba.conf': old, 'smdb-fence-owner': 'restore:1' });
    expect(r.files['pg_hba.conf']).not.toContain('restore:1');
    expect(r.files['pg_hba.conf'].split('\n').filter(l => l.endsWith('# smdb-write-fence'))).toHaveLength(2);
    expect(r.files['smdb-fence-owner']).toBe(OWNER);
    expect(r.files['postgresql.auto.conf']).toBe(`${AUTO}default_transaction_read_only = 'on'\n`);
  });

  it('S4: a volume that holds no database is refused and nothing is written', async () => {
    await expect(runOnDataDir(fleetBackup.startFenceScript(OWNER, '/pgdata'), '/pgdata', { 'pg_hba.conf': MANAGED_HBA })).rejects.toThrow();
  });

  it('S5: the pg_hba step fails (no pg_hba.conf): the owner file and the read-only default are put back, nothing is left aside, "undone"', async () => {
    const before = { PG_VERSION: '16\n', 'postgresql.auto.conf': `${AUTO}work_mem = '8MB'\n` };
    const r = await runOnDataDir(`(${fleetBackup.startFenceScript(OWNER, '/pgdata')}); echo "exit=$?"`, '/pgdata', before);
    expect(r.out).toBe('undone\nexit=4\n');
    expect(r.files).toEqual(before);
  });

  it('S6: the pg_hba step fails over an older fence: every file is as it was', async () => {
    const before = { PG_VERSION: '16\n', 'postgresql.auto.conf': `${AUTO}default_transaction_read_only = 'on'\n`, 'smdb-fence-owner': 'restore:1' };
    const r = await runOnDataDir(`(${fleetBackup.startFenceScript(OWNER, '/pgdata')}); echo "exit=$?"`, '/pgdata', before);
    expect(r.out).toBe('undone\nexit=4\n');
    expect(r.files).toEqual(before);
  });

  it('S7: a write that succeeds leaves nothing aside', async () => {
    const r = await runOnDataDir(fleetBackup.startFenceScript(OWNER, '/pgdata'), '/pgdata', { PG_VERSION: '16\n', 'pg_hba.conf': MANAGED_HBA, 'postgresql.auto.conf': AUTO, 'smdb-fence-owner': 'restore:1' });
    expect(Object.keys(r.files).sort()).toEqual(['PG_VERSION', 'pg_hba.conf', 'postgresql.auto.conf', 'smdb-fence-owner']);
  });

  it('S8 (review 2): a copy aside that fails stops the script before any write; the copy it made is removed by the next run', async () => {
    const before = { PG_VERSION: '16\n', 'pg_hba.conf': MANAGED_HBA, 'postgresql.auto.conf': AUTO, 'smdb-fence-owner': 'restore:1' };
    const cpFails = `cp() { case "$2" in *postgresql.auto.conf) echo 'cp: write error: No space left on device' >&2; return 1;; esac; command cp "$@"; }; `;
    const r = await runOnDataDir(`(${cpFails}${fleetBackup.startFenceScript(OWNER, '/pgdata')}); echo "exit=$?"`, '/pgdata', before);
    expect(r.out).toBe('exit=1\n');
    expect(r.files).toEqual({ ...before, 'smdb-fence-owner.prefence': 'restore:1' });
    const again = await runOnDataDir(fleetBackup.startFenceScript(OWNER, '/pgdata'), '/pgdata', r.files);
    expect(Object.keys(again.files).sort()).toEqual(['PG_VERSION', 'pg_hba.conf', 'postgresql.auto.conf', 'smdb-fence-owner']);
    expect(again.files['smdb-fence-owner']).toBe(OWNER);
  });
});

describe('NM50 review 2: the way-out texts', () => {
  it('W1: to keep the data the hand lift, run inside the container over the socket; a restore also lifts the fence but replaces the data', async () => {
    const { keepWayOut, destroyLaneWayOut, HAND_LIFT } = await import('../../src/instance/fleetBackupGuards');
    const { fenceWords } = await import('../../src/instance/maintenance');
    expect(HAND_LIFT).toMatch(/^lift it by hand from inside the database container \(the fence's pg_hba lines, while they stand, refuse every TCP login except a copy's replication; its read-only layer refuses writes until a session sets READ WRITE\): open psql as dbm_admin over the local socket \(docker exec -it <database container> psql -U dbm_admin -d postgres\)/);
    expect(HAND_LIFT).toContain('as root in the container (docker exec -u root <database container> sh), remove the lines ending in # smdb-write-fence from /var/lib/postgresql/data/pg_hba.conf');
    expect(keepWayOut()).toBe(`to keep its data as it is, ${HAND_LIFT}; a restore of a dump with the bot in Maintenance or Off also lifts the fence when it ends, but replaces the data with the dump's`);
    expect(destroyLaneWayOut('decommission')).toBe(`running the decommission again takes it over and deletes this database once its dump is taken; ${keepWayOut()}`);
    const w = fenceWords({ owner: OWNER, persisted: true });
    expect(w.retry).toBe(`To keep its data as it is, ${HAND_LIFT}; a restore of a dump with the bot in Maintenance or Off also lifts the fence when it ends, but replaces the data with the dump's`);
  });

  it('W2 (review 3): a fence no lane owns names the same hand lift', async () => {
    const { HAND_LIFT } = await import('../../src/instance/fleetBackupGuards');
    expect(fleetBackup.heldText({ readOnly: true, hba: true, holder: null }, 'a restore')).toMatch(new RegExp(`; if nothing should hold it, ${HAND_LIFT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  });
});

describe('NM50 startFleetDbSidecar with a fence', () => {
  it('F1: a stopped database: the fence is written into its volume, then the start, then the first connection meets both layers; no provisioning, no generation write', async () => {
    const r = await containerManager.startFleetDbSidecar('a', { retireRetry: true, fence: OWNER });
    expect(r).toEqual({ success: true, fence: 'held' });
    expect(at('fence-written(running=false)')).toBe(0);
    expect(at('up')).toBe(1);
    expect(connectionsFenced().length).toBeGreaterThan(0);
    expect(connectionsFenced().every(e => e.endsWith(':fenced'))).toBe(true);
    expect(st.log.indexOf(connectionsFenced()[0])).toBeGreaterThan(at('up'));
    fencedFiles(new RegExp(`^${OWNER}$`));
    expect({ provisions, generations }).toEqual({ provisions: 0, generations: 0 });
  });

  it('F2 (the control): a start without a fence writes nothing, opens the database, and provisions as before', async () => {
    expect(await containerManager.startFleetDbSidecar('a')).toEqual({ success: true });
    expect(st.log.some(e => e.startsWith('fence-written'))).toBe(false);
    expect(st.log[0]).toBe('up');
    expect(connectionsFenced().every(e => e.endsWith(':OPEN'))).toBe(true);
    expect(st.files['smdb-fence-owner']).toBeUndefined();
    expect({ provisions, generations }).toEqual({ provisions: 1, generations: 1 });
  });

  it("F3: a running, unfenced database: the fence goes into its volume, the up does not recreate it, and the answer says the server did not load it ('files')", async () => {
    st.running = true;
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: true, fence: 'files' });
    expect(st.log.slice(0, 3)).toEqual(['sql:OPEN', 'fence-written(running=true)', 'up --no-recreate']);
    expect(st.live).toEqual({ readOnly: false, hba: false });
    fencedFiles(new RegExp(`^${OWNER}$`));
    expect({ provisions, generations }).toEqual({ provisions: 0, generations: 0 });
  });

  it("F7 (review 3): a container docker reads running and restarting (psql fails) counts as stopped: the fence is written with no psql read first, and its server comes up under it: 'held'", async () => {
    st.running = true;
    st.restarting = true;
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: true, fence: 'held' });
    expect(st.log.slice(0, 2)).toEqual(['fence-written(running=true)', 'up']);
    expect(connectionsFenced().length).toBeGreaterThan(0);
    expect(connectionsFenced().every(e => e.endsWith(':fenced'))).toBe(true);
    fencedFiles(new RegExp(`^${OWNER}$`));
  });

  it('F17 (review 3): a running container, not restarting, whose fence layers cannot be read: nothing is written and no fence is answered', async () => {
    st.running = true;
    st.layersFail = true;
    const before = { ...st.files };
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: true });
    expect(st.log.some(e => e.startsWith('fence-written'))).toBe(false);
    expect(st.files).toEqual(before);
  });

  /** A running database the lane's earlier run left fenced: its lines are loaded, its owner names the same lane. */
  const earlierRun = () => {
    st.running = true;
    st.files['smdb-fence-owner'] = 'decommission:1';
    st.files['postgresql.auto.conf'] = `${AUTO}default_transaction_read_only = 'on'\n`;
    st.files['pg_hba.conf'] = `host replication all all reject # smdb-fence-owner=decommission:1 # smdb-write-fence\nhost all all all reject # smdb-fence-owner=decommission:1 # smdb-write-fence\n${MANAGED_HBA}`;
    st.live = { readOnly: true, hba: true };
  };

  it("F13 (review 3): running and fenced by the lane's earlier run, a TCP login refused: 'held'", async () => {
    earlierRun();
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: true, fence: 'held' });
    expect(st.log.filter(e => e === 'tcp-probe')).toHaveLength(1);
  });

  it("F14 (review 3): running and fenced by the lane's earlier run, every TCP probe inconclusive until the deadline: 'held'", async () => {
    earlierRun();
    st.tcpInconclusive = 1000;
    const saved = fleetBackup.fenceTiming.startProbeDeadlineMs;
    fleetBackup.fenceTiming.startProbeDeadlineMs = 600;
    try {
      expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: true, fence: 'held' });
    } finally {
      fleetBackup.fenceTiming.startProbeDeadlineMs = saved;
    }
    expect(st.log.filter(e => e === 'tcp-probe').length).toBeGreaterThan(1);
  });

  it("F15 (review 3): an inconclusive TCP probe is tried again, and a login that gets in answers 'files'", async () => {
    st.running = true;
    st.files['smdb-fence-owner'] = 'decommission:1';
    st.files['postgresql.auto.conf'] = `${AUTO}default_transaction_read_only = 'on'\n`;
    st.live = { readOnly: true, hba: false };
    st.tcpInconclusive = 2;
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: true, fence: 'files' });
    expect(st.log.filter(e => e === 'tcp-probe')).toHaveLength(3);
  });

  it('F16 (review 3): a started database whose read-back fails and that runs from another volume: the fence is stripped from the recorded volume, and the reply says so', async () => {
    st.startIgnoresFiles = true;
    st.mounts = ['volume bot-a-other'];
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({
      success: false,
      error: "the database started, but the write fence written into the volume bot-a-pgdata did not read back in force (read-only off, owner file 'decommission:1796000000000', pg_hba fence lines of decommission:1796000000000), and docker shows its data folder on volume bot-a-other, not the volume bot-a-pgdata, so it was not dumped; the container bot-a-postgres, which this start brought up, was stopped again; the write fence written into the volume bot-a-pgdata was removed from it again",
      containerTold: true,
    });
    expect(st.files['pg_hba.conf']).toBe(MANAGED_HBA);
    expect(st.files['smdb-fence-owner']).toBeUndefined();
    expect(st.files['postgresql.auto.conf']).toBe(AUTO);
  });

  const foreignFence = () => {
    st.running = true;
    st.files['smdb-fence-owner'] = 'restore:1';
    st.files['postgresql.auto.conf'] = `${AUTO}default_transaction_read_only = 'on'\n`;
    st.files['pg_hba.conf'] = `host replication all all reject # smdb-fence-owner=restore:1 # smdb-write-fence\nhost all all all reject # smdb-fence-owner=restore:1 # smdb-write-fence\n${MANAGED_HBA}`;
    st.live = { readOnly: true, hba: true };
    return { ...st.files };
  };

  it("F11 (review 2): a running database under another lane's fence: nothing is written into its volume and no fence is answered", async () => {
    const before = foreignFence();
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: true });
    expect(st.log.some(e => e.startsWith('fence-written'))).toBe(false);
    expect(st.log).toContain('up --no-recreate');
    expect(st.files).toEqual(before);
  });

  it("F12 (review 2): running with the read-only default live and this lane's pg_hba lines in the file but not loaded: 'files', since a TCP login is not refused", async () => {
    st.running = true;
    st.files['smdb-fence-owner'] = 'decommission:1';
    st.files['postgresql.auto.conf'] = `${AUTO}default_transaction_read_only = 'on'\n`;
    st.files['pg_hba.conf'] = `host all all all reject # smdb-fence-owner=decommission:1 # smdb-write-fence\n${MANAGED_HBA}`;
    st.live = { readOnly: true, hba: false };
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: true, fence: 'files' });
    expect(st.log).toContain('fence-written(running=true)');
    expect(st.live).toEqual({ readOnly: true, hba: false });
  });

  it("F8: a started database that answers without the fence (it read other files) is refused with what it read: 'files'", async () => {
    st.startIgnoresFiles = true;
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({
      success: false, fence: 'files',
      error: "the database started, but the write fence written into the volume bot-a-pgdata did not read back in force (read-only off, owner file 'decommission:1796000000000', pg_hba fence lines of decommission:1796000000000), so it was not dumped",
    });
  });

  it.each([
    ['docker does not say whether the container runs', () => { st.running = null; }, 'docker did not say whether the database container runs, so the write fence was not written and nothing was started'],
    ['the volume is absent', () => { st.volume = 'absent'; }, 'the volume bot-a-pgdata does not exist, so nothing was started'],
    ['docker does not say whether the volume exists', () => { st.volume = 'unknown'; }, 'docker did not say whether the volume bot-a-pgdata exists, so the write fence was not written and nothing was started'],
  ])('F4: %s: refused, nothing written, nothing started', async (_n, set, error) => {
    set();
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toEqual({ success: false, error });
    expect(st.log).toEqual([]);
  });

  it('F5: the write into the volume fails: nothing started, the reason given', async () => {
    st.fenceWriteFails = true;
    const r = await containerManager.startFleetDbSidecar('a', { fence: OWNER });
    expect(r.success).toBe(false);
    expect(r.error).toBe('the write fence could not be written into the volume bot-a-pgdata before the start (mv: cannot move: No space left on device), so the database was not started');
    expect(r.fence).toBeUndefined();
    expect(st.log).toEqual(['fence-written(running=false)']);
  });

  it('F10: the pg_hba step fails in the volume (no pg_hba.conf): nothing started, the files put back, and the reply says so', async () => {
    delete st.files['pg_hba.conf'];
    const before = { ...st.files };
    const r = await containerManager.startFleetDbSidecar('a', { fence: OWNER });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^the write fence could not be written into the volume bot-a-pgdata before the start \(.*\), so the database was not started; the files it had changed were put back$/);
    expect(r.fence).toBeUndefined();
    expect(st.files).toEqual(before);
    expect(st.log).toEqual(['fence-written(running=false)']);
  });

  it("F9: the up of a running container fails after the write: 'files', the server never loaded them", async () => {
    st.running = true;
    st.upFails = true;
    expect(await containerManager.startFleetDbSidecar('a', { fence: OWNER })).toMatchObject({ success: false, fence: 'files' });
  });

  it("F6: the start of a stopped container fails after the write: 'volume', the fence stands in the volume unread, for its next start", async () => {
    st.upFails = true;
    const r = await containerManager.startFleetDbSidecar('a', { fence: OWNER });
    expect(r).toMatchObject({ success: false, fence: 'volume' });
    fencedFiles(new RegExp(`^${OWNER}$`));
  });
});

describe('NM50 decommission starts the database under the fence', () => {
  it('D1: the fence is written, then the start; every connection and the dump meet the fence; the retire destroys it', async () => {
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(true);
    expect(r.dumpFile).toMatch(/^pre-decommission-/);
    expect(at('fence-written(running=false)')).toBe(0);
    expect(at('up')).toBe(1);
    const dumpAt = st.log.findIndex(e => e.startsWith('dump:'));
    expect(st.log[dumpAt]).toBe('dump:fenced');
    expect(connectionsFenced().every(e => e.endsWith(':fenced'))).toBe(true);
    expect(at('retire')).toBeGreaterThan(dumpAt);
    expect({ provisions, generations }).toEqual({ provisions: 0, generations: 0 });
  });

  it('D2: a failed dump leaves the fence on, says so, and sets the stuck-fence warning; nothing retired', async () => {
    st.dumpFails = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Refused, nothing was destroyed: the pre-decommission dump failed: /);
    expect(r.error).toMatch(FENCE_STAYS);
    expect(st.log).not.toContain('retire');
    expect(st.live).toEqual({ readOnly: true, hba: true });
    fencedFiles(/^decommission:\d+$/);
    expect(fleetBackup.getFleetFenceStuck('a')).toMatch(/a decommission stopped and left its write fence on; running the decommission again takes it over/);
  });

  it('D3: a fence that cannot be applied after the start leaves the start fence on and says so', async () => {
    st.settingsFail = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/the write fence could not be applied \(.*\), so no dump was taken; the write fence of a decommission stays on/);
    expect(st.log.some(e => e.startsWith('dump:'))).toBe(false);
    expect(st.live).toEqual({ readOnly: true, hba: true });
  });

  it('D4: a start that fails after the write says the fence stands in the volume and applies whenever the database runs from it', async () => {
    st.upFails = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Refused, nothing was destroyed: the database did not come up for the pre-decommission dump: /);
    expect(r.error).toMatch(FENCE_IN_VOLUME);
    expect(r.error).not.toMatch(/stays on/);
    expect(fleetBackup.getFleetFenceStuck('a')).toMatch(/^Whenever the database runs from the volume bot-a-pgdata, it is READ-ONLY and refuses every connection but the manager's, so the bot cannot reach it: a decommission stopped and left its write fence written there; running the decommission again takes it over/);
    const started = /but replaces the data with the dump's\. A restore starts the database itself/;
    expect(r.error).toMatch(started);
    expect(fleetBackup.getFleetFenceStuck('a')).toMatch(started);
    fencedFiles(/^decommission:\d+$/);
  });

  it('D15 (review 3): a started database that runs from another volume and fails the read-back: the fence is stripped from the recorded volume, the reply says so, no fence is claimed', async () => {
    st.startIgnoresFiles = true;
    st.mounts = ['volume bot-a-other'];
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/did not read back in force .*, and docker shows its data folder on volume bot-a-other, not the volume bot-a-pgdata, so it was not dumped; the container bot-a-postgres, which this start brought up, was stopped again; the write fence written into the volume bot-a-pgdata was removed from it again$/);
    expect(r.error).not.toMatch(/stays (on|written)/);
    expect(st.log.some(e => e.startsWith('dump:'))).toBe(false);
    expect(st.files['pg_hba.conf']).toBe(MANAGED_HBA);
    expect(st.files['smdb-fence-owner']).toBeUndefined();
    expect(st.files['postgresql.auto.conf']).toBe(AUTO);
  });

  it('D14 (review 2): the start fence write fails and so does putting the files back: the reply says a layer may stand, and the stuck-fence warning is set', async () => {
    delete st.files['pg_hba.conf'];
    st.undoFails = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Refused, nothing was destroyed: the database did not come up for the pre-decommission dump: the write fence could not be written into the volume bot-a-pgdata before the start \(.*\), so the database was not started; putting the volume's files back failed too, so a layer of it may stand in the volume\. /);
    expect(st.log).toEqual(['fence-written(running=false)']);
    expect(fleetBackup.getFleetFenceStuck('a')).toMatch(/^The database may be READ-ONLY or refuse the bot's connections whenever it runs from the volume bot-a-pgdata: the write fence of a decommission \(started .* UTC\) could not be written into it before the start, and putting its files back failed too, so a layer of it may stand there; running the decommission again takes it over/);
  });

  it('D5: a teardown that fails lifts what the lane applied, as before', async () => {
    st.retireFails = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/the teardown failed: volume busy$/);
    expect(st.live).toEqual({ readOnly: false, hba: false });
    expect(st.files['pg_hba.conf']).toBe(MANAGED_HBA);
    expect(st.files['smdb-fence-owner']).toBeUndefined();
    expect(st.files['postgresql.auto.conf']).not.toMatch(/default_transaction_read_only/);
  });

  it('D6: cut after the start (the start fails), then run again: the fence is written again before the second start, and the run finishes under it', async () => {
    st.upFails = true;
    expect((await decommissionFleetDb('a')).success).toBe(false);
    st.upFails = false;
    st.log = [];
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(true);
    expect(st.log.slice(0, 2)).toEqual(['fence-written(running=false)', 'up']);
    expect(connectionsFenced().every(e => e.endsWith(':fenced'))).toBe(true);
    expect(st.log).toContain('retire');
  });

  it('D7: cut after the dump failed (the database left running fenced), then run again: the new owner goes into the running volume, the up keeps it running, the run finishes under the fence', async () => {
    st.dumpFails = true;
    expect((await decommissionFleetDb('a')).success).toBe(false);
    st.dumpFails = false;
    st.log = [];
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(true);
    expect(st.log.slice(0, 3)).toEqual(['sql:fenced', 'fence-written(running=true)', 'up --no-recreate']);
    expect(connectionsFenced().every(e => e.endsWith(':fenced'))).toBe(true);
    expect(st.log).toContain('retire');
  });

  const unfenced = () => {
    expect(st.live).toEqual({ readOnly: false, hba: false });
    expect(st.files['pg_hba.conf']).toBe(MANAGED_HBA);
    expect(st.files['smdb-fence-owner']).toBeUndefined();
    expect(st.files['postgresql.auto.conf']).toBe(AUTO);
    expect(fleetBackup.getFleetFenceStuck('a')).toBeNull();
  };

  it('D8: a database already running unfenced and a failed dump: the lift as before NM50, the files written at the start lifted with it', async () => {
    st.running = true;
    st.dumpFails = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Refused, nothing was destroyed: the pre-decommission dump failed: /);
    expect(r.error).not.toMatch(/stays on/);
    unfenced();
  });

  it('D9: a database already running unfenced and a fence refused before it changed anything: the files written at the start are lifted, no fence is claimed', async () => {
    st.running = true;
    st.settingsFail = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/the write fence could not be applied \(.*\), so no dump was taken\. The database was left running/);
    unfenced();
  });

  it('D10: a started database that answers without the fence: refused, its layers lifted from the volume, nothing dumped', async () => {
    st.startIgnoresFiles = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/did not read back in force .*, so it was not dumped\. If its container started/);
    expect(st.log.some(e => e.startsWith('dump:'))).toBe(false);
    unfenced();
  });

  it('D11: the up of a database already running unfenced fails: the layers written into its volume are lifted, no fence is claimed', async () => {
    st.running = true;
    st.upFails = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Refused, nothing was destroyed: the database did not come up for the pre-decommission dump: .*no space left on device\. If its container started/);
    unfenced();
  });

  const foreignFence = () => {
    st.running = true;
    st.files['smdb-fence-owner'] = 'restore:1';
    st.files['postgresql.auto.conf'] = `${AUTO}default_transaction_read_only = 'on'\n`;
    st.files['pg_hba.conf'] = `host replication all all reject # smdb-fence-owner=restore:1 # smdb-write-fence\nhost all all all reject # smdb-fence-owner=restore:1 # smdb-write-fence\n${MANAGED_HBA}`;
    st.live = { readOnly: true, hba: true };
  };
  /** The restore's stuck-fence warning, as a lift that found its layers sets it. */
  const restoreWarning = async () => {
    await fleetBackup.liftLaneFence('a', primary, 'decommission:5', 'a decommission', 'x');
    const warning = fleetBackup.getFleetFenceStuck('a');
    expect(warning).toMatch(/belong to a restore/);
    st.log = [];
    return { warning, files: { ...st.files } };
  };

  it("D12 (review 2): another lane's fence on a running database and a fence refused before it changed anything: its layers and its stuck warning stay as they were", async () => {
    foreignFence();
    const before = await restoreWarning();
    st.settingsFail = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/the write fence could not be applied \(.*\), so no dump was taken\. The database was left running/);
    expect(r.error).not.toMatch(/stays on/);
    expect(st.log.some(e => e.startsWith('fence-written'))).toBe(false);
    expect(st.files).toEqual(before.files);
    expect(st.live).toEqual({ readOnly: true, hba: true });
    expect(fleetBackup.getFleetFenceStuck('a')).toBe(before.warning);
  });

  it("D13 (review 2): another lane's fence on a running database and a failed dump: the start writes nothing, and the lane goes as before NM50 (applyWriteFence takes the fence over, the lift removes it)", async () => {
    foreignFence();
    await restoreWarning();
    st.dumpFails = true;
    const r = await decommissionFleetDb('a');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Refused, nothing was destroyed: the pre-decommission dump failed: /);
    expect(r.error).not.toMatch(/stays on/);
    expect(st.log.some(e => e.startsWith('fence-written'))).toBe(false);
    unfenced();
  });
});

describe('NM50 the rejoin (stale-primary re-seed) starts the old main under the fence', () => {
  /** The lane runs those sh scripts too, so the waits of one row together end by its start plus its limit, less TEST_WAIT_MS so the wait's own error shows first. */
  let end = 0;
  beforeEach(() => { end = performance.now() + ROW_MS - TEST_WAIT_MS; });
  const settled = async () => {
    await pollUntil(() => containerManager.getBot('a')?.fleetDbReplicaSeed?.parked || containerManager.getBot('a')?.fleetDbReplicaSeed?.committed, 10, end - performance.now());
    await pollUntil(() => containerManager.getBot('a')?.fleetDbReplicaSeed?.parked, 10, end - performance.now());
    return containerManager.getBot('a')!;
  };
  const start = () => reseedStalePrimary(containerManager.getBot('a')!, codeFor('postgresql://replicator:fakepass@primary.invalid:5433/app'), 'standby.invalid', 5440, true);

  it('R1: the fence is written, then the start; every connection and the dump meet the fence, then the retire', async () => {
    const first = await start();
    expect(first.error ?? '').toBe('');
    expect(first).toMatchObject({ success: true });
    await settled();
    expect(at('fence-written(running=false)')).toBe(0);
    expect(at('up')).toBe(1);
    const dumpAt = st.log.findIndex(e => e.startsWith('dump:'));
    expect(st.log[dumpAt]).toBe('dump:fenced');
    expect(at('retire')).toBeGreaterThan(dumpAt);
    expect(connectionsFenced(at('retire')).every(e => e.endsWith(':fenced'))).toBe(true);
    expect({ provisions, generations }).toEqual({ provisions: 0, generations: 0 });
  });

  it('R2: a failed dump parks the seed with the fence left on and named; nothing retired', async () => {
    st.dumpFails = true;
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(st.log).not.toContain('retire');
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/the safety dump failed, so nothing was destroyed: .*; the write fence of a re-seed stays on, so the database is READ-ONLY and refuses every connection but the manager's, so the bot cannot reach it; rejoining as a copy again takes it over/);
    expect(st.live).toEqual({ readOnly: true, hba: true });
    fencedFiles(/^reseed:\d+$/);
    expect(fleetBackup.getFleetFenceStuck('a')).toMatch(/a re-seed stopped and left its write fence on/);
  });

  it('R3: a start that fails after the write parks the seed and names the fence in the volume', async () => {
    st.upFails = true;
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/the database did not come up for the safety dump, so nothing was destroyed: .*; the write fence of a re-seed stays written in the volume bot-a-pgdata: whenever the database runs from it, it is READ-ONLY/);
    fencedFiles(/^reseed:\d+$/);
  });

  it("R6 (review 2): the up of an old main already running unfenced fails: the layers written into its volume are lifted ('files'), no fence is claimed", async () => {
    st.running = true;
    st.upFails = true;
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/the database did not come up for the safety dump, so nothing was destroyed: .*no space left on device/);
    expect(bot.fleetDbReplicaSeed?.lastError).not.toMatch(/stays (on|written)/);
    expect(st.log).toContain('fence-written(running=true)');
    expect(st.live).toEqual({ readOnly: false, hba: false });
    expect(st.files['pg_hba.conf']).toBe(MANAGED_HBA);
    expect(st.files['smdb-fence-owner']).toBeUndefined();
    expect(st.files['postgresql.auto.conf']).toBe(AUTO);
  });

  it('R4: a refusal after the dump (another cluster) lifts what the lane applied, as before', async () => {
    st.identity = '9999|2';
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/is not a copy of this one/);
    expect(st.log).not.toContain('retire');
    expect(st.live).toEqual({ readOnly: false, hba: false });
    expect(st.files['pg_hba.conf']).toBe(MANAGED_HBA);
    expect(st.files['smdb-fence-owner']).toBeUndefined();
  });

  it('R5: cut after the start, then rejoined again: the second run takes the fence over and finishes under it', async () => {
    st.dumpFails = true;
    expect(await start()).toMatchObject({ success: true });
    await settled();
    st.dumpFails = false;
    st.log = [];
    const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
    delete reg.instances.a.fleetDbReplicaSeed;
    delete reg.instances.a.fleetDbReplica;
    fs.writeFileSync(REGISTRY, JSON.stringify(reg, null, 2));
    expect(await start()).toMatchObject({ success: true });
    await settled();
    expect(st.log.slice(0, 3)).toEqual(['sql:fenced', 'fence-written(running=true)', 'up --no-recreate']);
    expect(st.log.find(e => e.startsWith('dump:'))).toBe('dump:fenced');
    expect(connectionsFenced(at('retire')).every(e => e.endsWith(':fenced'))).toBe(true);
    expect(st.log).toContain('retire');
  });
});
