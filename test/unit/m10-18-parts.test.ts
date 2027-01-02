// M10-18A: the restore cut into parts. Real containerManager, maintenance and setAside over a fake docker and a fake Postgres.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-18-parts-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir,
    /** Every call to docker with its arguments whole, and the stops, starts and login reads between them. */
    log: [] as string[],
    live: {} as Record<string, string[] | null>,
    /** Runs before a call to docker; a throw is docker's client that crashes. */
    onCall: null as null | ((line: string) => void),
    folderFails: false,
  };
});

vi.mock('../../src/docker/processStart', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/processStart')>();
  const seen = (args: readonly string[]) => {
    const line = args.join(' ');
    h.log.push(line);
    h.onCall?.(line);
  };
  return {
    ...real,
    startProcess: (cmd: string, args: readonly string[], opts?: any) => { seen(args); return real.startProcess(cmd, args, opts); },
    execFileGuarded: (cmd: string, args: readonly string[], opts: any, cb: any) => { seen(args); return real.execFileGuarded(cmd, args, opts, cb); },
  };
});
vi.mock('child_process', async (importOriginal) => {
  const base = await (await import('./nm31-run')).childProcessMock(await importOriginal(), require('fs')) as any;
  const fakes = await import('./restore-fake');
  const toc = fakes.withTocFake(base.spawn);
  const spawn = (cmd: string, args: string[], opts?: any) => (fakes.isMetaTx(args) && !fakes.claimDb.dropSeen ? base.spawn : toc)(cmd, args, opts);
  const answered = fakes.withRestoreFakes(base.execFile);
  const execFile = (cmd: string, args: string[], opts: any, cb: any) => {
    const name = String(args[args.length - 1]);
    if (args[0] === 'stop') for (const [id, names] of Object.entries(h.live)) if (names) h.live[id] = names.filter(n => n !== name);
    return answered(cmd, args, opts, cb);
  };
  const exec = (command: string, opts: any, cb?: any) => { h.log.push(command); h.onCall?.(command); return base.exec(command, opts, cb); };
  return { ...base, execFile, exec, spawn, default: { ...base.default, execFile, exec, spawn } };
});
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const base = (await import('./nm31-run')).fsMock(real) as any;
  const FOLDER = -18;
  const own = {
    openSync: (p: any, flags: any, mode?: any) => (h.folderFails && flags === 'r' && real.statSync(p).isDirectory() ? FOLDER : real.openSync(p, flags, mode)),
    fsyncSync: (fd: number) => { if (fd === FOLDER) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); real.fsyncSync(fd); },
    closeSync: (fd: number) => { if (fd !== FOLDER) real.closeSync(fd); },
  };
  return { ...base, ...own, default: { ...base.default, ...own } };
});
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const { run } = await import('./nm31-run');
  return {
    ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
    volumeState: (name: string) => run.volumes[name] ?? 'absent',
    listBotContainersAsync: async () => [],
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as appHookClient from '../../src/instance/appHookClient';
import { chainOpenText } from '../../src/instance/chain';
import * as dbLogin from '../../src/instance/dbLogin';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { claimFleetBackupBusy, isFleetBackupBusy, releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import * as fleetJoin from '../../src/instance/fleetJoin';
import { KEPT_TEXT } from '../../src/instance/keptData';
import * as maintenance from '../../src/instance/maintenance';
import { damageTiming, prepareNewDatabase, setAsideOffer } from '../../src/instance/setAside';
import { docker, resetDocker } from './nm2-docker';
import { clearRegistry, dumpsDir, seedBot, stored } from './nm2-harness';
import { resetRun, run } from './nm31-run';
import { soDbOf } from './nm31-save';
import { answerDatabase, app, CONTAINER, db, patchRegistry, resetSeed, seedMain, SMDB } from './nm31-seed';
import { claimDb, resetClaimDb, writeDumpMeta } from './restore-fake';
import { fenceOwners } from './fence-fake';
import { COPY_PEM } from './join-fake';
import { breakRegistry, mendRegistry } from './nm165-registry';

const FILE = 'daily-2026-12-20T04-00-00-000Z.dump';
const ID = 'chain-18a';
const PANIC = 'PANIC:  could not locate a valid checkpoint record';
const RESET_ONLY = "; only the database's own settings and its grants to dbm_meta and dbm_work were reset (its connection limit, its template and connection flags, its database-level settings and those grants)";
const STOPPING = (between: string) => `The manager is shutting down, so the restore was refused${between}: restore again once it is back up`;
const EMPTY_STAY = (names: string) => `; these bots use the same database and were left stopped, because the new database is empty: ${names}; start them by hand once a backup is restored`;
const asideOf = (volume: string) => `The volume ${volume} was set aside unchanged under Kept data, and the new database holds none of the bot's data: restore a dump into it before choosing Running, or put the kept data back`;
const EARLIER = { file: 'daily-2026-12-18T04-00-00-000Z.dump', text: 'An earlier restore finished, but its fence stayed on', at: '2026-12-19T05:00:00.000Z', doubt: false };
const PENDING = (back = '') => `Restore of ${FILE} has not finished: if it is no longer running (the manager restarted), the database may be missing or hold a partial restore, and its write fence may still be on; restore a dump again before choosing Running${back}`;

/** One save of the registry: what the write replaces is in the one before it. */
type Saved = { notice?: any; chain?: any; replacedBy?: any; pushBroken?: any; runAgain?: number };
const savedOf = (file: string): Saved => {
  const a = JSON.parse(fs.readFileSync(file, 'utf-8')).instances.a;
  return { notice: a?.fleetRestoreError, chain: a?.chain, replacedBy: a?.fleetDb?.replacedBy, pushBroken: a?.fleetDb?.pushBroken, runAgain: a?.fleetDb?.handover?.runAgainGeneration };
};
let saves: Saved[] = [];
let refuseSave: null | ((next: Saved) => boolean) = null;
let refused: Saved[] = [];
const ENOSPC = 'ENOSPC: no space left on device, write';
/** The notice just before the drop: the first one and, at its end in brackets, what holds the database as it was. */
const isSecond = (next: Saved) => /^Restore of \S+ has not finished: .*\)$/.test(next.notice?.text ?? '');
const registryFile = () => path.join(h.dir, 'instances.json');

let damaged = false;
let oldVolume = '';
const onDamaged = () => damaged && stored().fleetDb.volume === oldVolume;
/** Bots whose stop fails, and what runs when a bot's stop or start begins. */
let stopFails: Record<string, string> = {};
let onStop: null | ((id: string) => void) = null;
let onStart: null | ((id: string) => void) = null;
const starts = () => h.log.filter(l => l.startsWith('[bot]') && l.includes(' start '));
const stops = () => h.log.filter(l => l.startsWith('[bot]') && l.includes(' stop '));
const dockerLine = (word: string) => h.log.findIndex(l => l.includes(word));
const readOnlyLifted = () => h.log.some(l => l.includes('ALTER SYSTEM RESET default_transaction_read_only'));
const held = (id: string) => containerManager.databaseHoldRefusal(id, 'Start') !== null;

beforeEach(async () => {
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => {});
  resetDocker();
  resetRun();
  resetClaimDb({ generation: { generation: 5, machine: 'this', since: null } });
  fenceOwners.clear();
  clearRegistry();
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.rmSync(path.join(h.dir, 'backups'), { recursive: true, force: true });
  resetSeed();
  maintenance.resetMaintenanceState();
  damaged = false;
  damageTiming.gapMs = 1;
  stopFails = {};
  onStop = null;
  onStart = null;
  refuseSave = null;
  Object.assign(h, { onCall: null, folderFails: false, live: {} });
  await seedMain();
  answerDatabase();
  db.login = { ok: true, login: { inRecovery: false, canLogin: false, sessions: 0 } };
  vi.spyOn(dbLogin, 'readBotLogin').mockImplementation(async () => {
    h.log.push('[login] read');
    h.onCall?.('[login] read');
    if (onDamaged()) return { ok: false, error: 'the container is restarting' } as any;
    return soDbOf(CONTAINER).order?.state === 'running' ? { ok: true, login: { inRecovery: false, canLogin: true, sessions: 0 } } : db.login;
  });
  vi.spyOn(dbLogin, 'blockBotLogin').mockResolvedValue({ ok: true } as any);
  vi.spyOn(dbLogin, 'endBotSessions').mockResolvedValue({ ok: true });
  vi.spyOn(containerManager, 'runningInstanceContainers').mockImplementation(async id => (id in h.live ? h.live[id] : []));
  vi.spyOn(containerManager, 'liveContainerNames').mockImplementation(async id => (id in h.live ? h.live[id] : []));
  const stop = (id: string) => {
    h.log.push(`[bot] stop ${id}`);
    onStop?.(id);
    if (stopFails[id]) return { success: false, error: stopFails[id] };
    const copy = `bot${id}-copy`;
    if (h.live[id]?.every(n => n === copy)) return { success: false, error: 'Bot is not running' };
    h.live[id] = [];
    return { success: true };
  };
  vi.spyOn(containerManager, 'stopBot').mockImplementation(async id => stop(id));
  vi.spyOn(containerManager, 'stopBotInOp').mockImplementation(async (id) => {
    const r = stop(id);
    // The stop of the host takes its database down with it.
    if (r.success) docker.running[CONTAINER] = false;
    return r;
  });
  vi.spyOn(containerManager, 'startBot').mockImplementation(async (id) => { h.log.push(`[bot] start ${id}`); onStart?.(id); return { success: true }; });
  oldVolume = stored().fleetDb.volume;
  run.holderToBase = true;
  run.volumes[oldVolume] = 'exists';
  docker.running[CONTAINER] = true;
  docker.overrides.unshift(
    { match: a => a[0] === 'inspect' && a.join(' ').includes('.State.Restarting'), answer: () => ({ ok: true, stdout: onDamaged() && docker.running[CONTAINER] ? 'true true\n' : `${docker.running[CONTAINER] === true} false\n` }) },
    { match: a => a[0] === 'inspect' && a.join(' ').includes('.RestartCount'), answer: { ok: true, stdout: '3|1|false|\n' } },
    { match: a => a[0] === 'logs', answer: { ok: true, stderr: `LOG:  starting PostgreSQL 16.4\n${PANIC}\nLOG:  database system is shut down\n` } },
    { match: a => a.join(' ').includes('FROM pg_database WHERE datname'), answer: { ok: true, stdout: '1\n' } },
  );
  fs.mkdirSync(dumpsDir(), { recursive: true });
  fs.writeFileSync(path.join(dumpsDir(), FILE), 'dump');
  writeDumpMeta(dumpsDir(), FILE);
  saves = [];
  refused = [];
  run.beforeRename = (from, to) => {
    if (path.resolve(to) !== path.resolve(registryFile()) || !refuseSave) return;
    const next = savedOf(from);
    if (!refuseSave(next)) return;
    refused.push(next);
    throw Object.assign(new Error(ENOSPC), { code: 'ENOSPC' });
  };
  run.afterRename = (_from, to) => {
    if (path.resolve(to) !== path.resolve(registryFile())) return;
    const now = savedOf(to);
    const before = saves.at(-1);
    saves.push(now);
    if (claimDb.dropSeen && before && !!before.notice && !now.notice) claimDb.genEvents.push('cleared');
  };
  h.log.length = 0;
});
afterEach(() => {
  mendRegistry();
  releaseFleetBackupBusy('a');
  containerManager.releaseDatabaseLane(['a', 'b', 'c', 'd']);
  expect(containerManager.isBotBusy('a')).toBeNull();
  vi.restoreAllMocks();
});
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

/** Another bot on the same database. `runs`: what docker runs of it. */
const share = (id: string, runs: string[], record: Record<string, unknown> = {}) => {
  seedBot({ sourceUrl: SMDB, ...record }, id);
  envManager.setEnvVars(id, { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: envManager.getEnvVars('a').DATA_BACKEND_URL });
  h.live[id] = runs;
};
const copyOf = (id: string) => ({ fleetDbReplica: { containerName: `bot${id}-copy`, volume: `bot${id}-copy-data`, slot: 's', primaryHost: 'main.invalid', primaryPort: 15432, certHost: 'x' } });
/** b runs, and of c only its live copy. */
const othersUp = () => {
  share('b', ['botb-app']);
  share('c', ['botc-copy'], copyOf('c'));
};
const inMaintenance = () => patchRegistry('a', { maintenance: { ...stored().maintenance, state: 'maintenance' } });
const quiet = () => { h.log.length = 0; saves = []; refused = []; claimDb.genEvents.length = 0; };

const restore = (choices: fleetBackup.RestoreChoices = {}): Promise<any> => fleetBackup.restoreFleetBackup('a', FILE, choices);
/** The lane with its caller's lock and slot; the slot stays the caller's. */
const LANE = 'run-again';
const laneRestore = async (): Promise<any> => {
  expect(claimFleetBackupBusy('a')).toBe(true);
  try {
    const r = await containerManager.withExternalBotOp('a', LANE, () => fleetBackup.restoreUnderLane('a', FILE, LANE));
    expect(isFleetBackupBusy('a')).toBe(true);
    return r;
  } finally {
    releaseFleetBackupBusy('a');
  }
};

const chainOf = (over: Record<string, unknown> = {}): any => ({
  id: ID, kind: 'restore', step: 'check', startedAt: '2026-12-31T10:00:00.000Z', before: { state: 'off', ran: false, db: true }, restore: { file: FILE }, ...over,
});
const openChain = (over: Record<string, unknown> = {}) => { expect(containerManager.openChainIf('a', chainOf(over))).toBeNull(); };

/**
 * A restore that keeps a chain's record, run through the exported parts as the operation of M10-18B will run them. This
 * is the one place that knows how the parts are called; `between` runs after the backup was read and its step is saved.
 */
const PARTS = ['admitRestore', 'restoreRun', 'databaseUp', 'readBackup', 'replaceData'];
async function operate(between: () => void = () => {}): Promise<any> {
  const parts = fleetBackup as any;
  const missing = PARTS.filter(name => typeof parts[name] !== 'function');
  if (missing.length) throw new Error(`fleetBackup.ts does not export the parts of a restore yet: ${missing.join(', ')}`);
  openChain();
  return containerManager.withExternalBotOp('a', 'restore', async () => {
    const admitted = parts.admitRestore('a', FILE, null, ID);
    if ('end' in admitted) return admitted.end;
    const r = parts.restoreRun(admitted, { op: 'restore', lane: false, chain: ID, choices: {} });
    const others = ['b', 'c', 'd'].filter(id => stored(id));
    expect(claimFleetBackupBusy('a')).toBe(true);
    containerManager.holdForDatabaseLane(others, 'A database restore');
    r.held.push(...others);
    try {
      const down = await parts.databaseUp(r);
      if (down) return down.end;
      const read = await parts.readBackup(r);
      if ('end' in read) return read.end;
      containerManager.chainStep('a', ID, 'backup');
      between();
      return await parts.replaceData(r, read.prepared);
    } finally {
      containerManager.releaseDatabaseLane(others);
      releaseFleetBackupBusy('a');
    }
  });
}

const WHAT: Array<[string, string]> = [
  ['pg_dump', 'the backup made before'], ['DROP DATABASE', 'the drop'], ['--no-owner', 'pg_restore'], ['-l -n smdb_manager', 'the contents of smdb_manager'],
  ['--data-only -n smdb_manager', 'the rows of smdb_manager'], ['ALTER SYSTEM SET default_transaction_read_only', 'the fence'], ['ALTER SYSTEM RESET default_transaction_read_only', 'the lift'],
  ['FROM pg_database WHERE datname', 'whether the database exists'], ['RESET ALL', 'the reset of its settings'], ["setval('smdb_data.claim_seq'", 'the raise of the claims'],
  ['INSERT INTO smdb_manager.restore_state', 'the restore record'], ['SET pending = false', 'the restore record finished'], ['INSERT INTO smdb_manager.generation', 'the generation'],
  ['SELECT count(*) AS c FROM', 'the count'], ["to_regclass('smdb_data.claim_seq')", 'the claim tables'], ['SELECT coalesce(GREATEST(', 'the claim floor'],
];
/** Everything that differs from run to run, by its name; a long call keeps its begin and the hash of the whole. */
const whole = (log: string[]) => log.map((l) => {
  const same = (l.startsWith('docker compose ') ? l.split(h.dir).join('<dir>').replace(/\\/g, '/') : l)
    .replace(/\b(restore|dump):\d{13}\b/g, '$1:<ms>').replace(/\d{4}-\d\d-\d\d[T ]\d\d[:-]\d\d[:-]\d\d(?:[.-]\d{3})?Z/g, '<time>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>').replace(/\b[0-9a-f]{16,64}\b/g, '<hex>').replace(/\r?\n/g, ' ');
  if (same.length <= 120) return same;
  const what = WHAT.find(([word]) => same.includes(word))?.[1] ?? same.slice(0, 90);
  return `${what} #${createHash('sha1').update(same).digest('hex').slice(0, 10)}`;
});
const DUMP = expect.stringMatching(/^pre-restore-.*\.dump$/);
const STEPS = (over: Record<string, unknown> = {}) => ({
  stopped: [], preRestoreDump: DUMP, restored: true, claimFloor: 7, guildsRaised: ['g1', 'g2'], claimRaisedTo: 8, shardClaimsRaised: null, shardClaimsExpired: null,
  botState: 'off', restarted: [], generation: 6, counts: { result: 'matched', tables: 2, rows: 3, text: null }, ...over,
});
const NO_STEPS = {
  stopped: [], preRestoreDump: null, restored: false, claimFloor: null, guildsRaised: null, claimRaisedTo: null, shardClaimsRaised: null, shardClaimsExpired: null,
  botState: null, restarted: [], generation: null, counts: null,
};

// Recorded at b8d26da, before the split.
const RUNS = 'inspect -f {{.State.Running}} bota-fleet-postgres';
const RELOAD = 'exec bota-fleet-postgres psql -X -U dbm_admin -d postgres -tA -v ON_ERROR_STOP=1 -c SELECT pg_reload_conf()';
const DB_UP = [
  'container inspect -f {{.State.Status}} bota-fleet-postgres',
  'container inspect -f {{.Image}} bota-fleet-postgres',
  'docker compose -f "<dir>/bots/a/docker-compose.yml" -p "bota" up -d fleet-postgres',
  'docker exec "bota-fleet-postgres" pg_isready -h 127.0.0.1 -U "smdb" -d "smdb"',
];
const READ_BACKUP = [
  '[login] read',
  'exec -i bota-fleet-postgres sh -c "$@"; r=$?; cat >/dev/null; exit $r sh timeout -s KILL 60 pg_restore -l',
  'the contents of smdb_manager #3941237fbc',
  'the rows of smdb_manager #54f0dc4ee6',
];
const TO_THE_DROP = [
  'exec bota-fleet-postgres psql -X -U dbm_admin -d postgres -tA -v ON_ERROR_STOP=1 -c SELECT #64c502bcaa',
  'exec -u root bota-fleet-postgres sh -c f=/var/lib/postgresql/data/smdb-fence-owner; printf #6c3ad80319',
  'the fence #afe12a63c9',
  "exec -u root bota-fleet-postgres sh -c f=/var/lib/postgresql/data/pg_hba.conf; { printf '% #68925bc854",
  RELOAD,
  'exec bota-fleet-postgres psql -X -h 127.0.0.1 -U dbm_admin -d postgres -w -tAc SELECT 1',
  'exec bota-fleet-postgres psql -X -U dbm_admin -d postgres -tA -v ON_ERROR_STOP=1 -c SELECT #36c6172b11',
  'exec bota-fleet-postgres psql -X -U dbm_admin -d postgres -tA -v ON_ERROR_STOP=1 -c SELECT #36c6172b11',
  'whether the database exists #8236687ca9',
  'the reset of its settings #7d68bf7de8',
  RUNS,
  'exec -e PGOPTIONS=-c search_path=pg_catalog,pg_temp -c lock_timeout=0 -c statement_timeout #8ce13d52a1',
  'the backup made before #57dba9f92a',
  'the claim tables #4c130ad768',
  'the claim floor #9d43481f7a',
  'exec -e PGOPTIONS=-c search_path=pg_catalog,pg_temp -c lock_timeout=0 -c statement_timeout #6590d2f9da',
  'the restore record #0f70d5b6b7',
  'exec -i bota-fleet-postgres sh -c cat > /tmp/smdb-restore.list',
  'the drop #51dfd21f3a',
  'exec -e PGOPTIONS=-c search_path=pg_catalog,pg_temp -c lock_timeout=0 -c statement_timeout #997995d194',
  'pg_restore #a54f94fa66',
];
const HBA_GONE = [
  'exec -u root bota-fleet-postgres sh -c (f=/var/lib/postgresql/data/pg_hba.conf; [ -e "$f"  #9c501de064',
  RELOAD,
];
const TO_THE_END = [
  'the count #21e96e6021',
  'the claim tables #4c130ad768',
  'the raise of the claims #56d772b2b2',
  'exec -e PGOPTIONS=-c search_path=pg_catalog,pg_temp -c lock_timeout=0 -c statement_timeout #6590d2f9da',
  'the generation #22a06ee30c',
  ...HBA_GONE,
  'exec bota-fleet-postgres psql -X -U dbm_admin -d postgres -tA -v ON_ERROR_STOP=1 -c SELECT #c4c8fd4ea9',
  'the lift #fb58579049',
  'exec -u root bota-fleet-postgres sh -c f=/var/lib/postgresql/data/smdb-fence-owner; [ -e " #086994d558',
  'the restore record finished #7e2e9a5543',
  '[bot] start b',
];

describe('M10-18A 1: the present restore makes the same calls in the same order and gives the same answer', () => {
  beforeEach(() => { share('b', ['botb-app']); });

  it('in Maintenance: the login is read once, before the backup, and the bot is not touched', async () => {
    inMaintenance();
    expect(await restore()).toEqual({ success: true, steps: STEPS({ stopped: ['b'], restarted: ['b'], botState: 'maintenance' }) });
    expect(whole(h.log)).toEqual([RUNS, ...READ_BACKUP, '[bot] stop b', RUNS, ...TO_THE_DROP, ...TO_THE_END]);
  });

  it('in Off with its app running: it is stopped like the other one, its database comes back alone, and it is not started', async () => {
    h.live.a = ['bota-app'];
    expect(await restore()).toEqual({ success: true, steps: STEPS({ stopped: ['a', 'b'], restarted: ['b'] }) });
    expect(whole(h.log)).toEqual([RUNS, ...READ_BACKUP, '[bot] stop a', '[bot] stop b', RUNS, ...DB_UP, ...TO_THE_DROP, ...TO_THE_END]);
  });

  it('in Off with its database down: the database is started before its login and the backup are read', async () => {
    docker.running[CONTAINER] = false;
    expect(await restore()).toEqual({ success: true, steps: STEPS({ stopped: ['b'], restarted: ['b'] }) });
    expect(whole(h.log)).toEqual([RUNS, ...DB_UP, ...READ_BACKUP, '[bot] stop b', RUNS, ...TO_THE_DROP, ...TO_THE_END]);
  });

  it('ruling 6: the bot itself and the others are held while the backup is read, and nobody at the end', async () => {
    const at: boolean[][] = [];
    claimDb.onToc = () => { at.push([held('a'), held('b')]); };
    expect((await restore()).success).toBe(true);
    expect(at).toEqual([[true, true]]);
    expect([held('a'), held('b'), isFleetBackupBusy('a')]).toEqual([false, false, false]);
  });
});

describe('M10-18A 2: the lane of Run the main here again', () => {
  beforeEach(() => { share('b', ['botb-app']); inMaintenance(); });

  it('a good backup: the calls of the present restore, no question, no chain, and the slot stays its caller\'s', async () => {
    expect(await laneRestore()).toEqual({ success: true, steps: STEPS({ stopped: ['b'], restarted: ['b'], botState: 'maintenance' }) });
    expect(whole(h.log)).toEqual([RUNS, ...READ_BACKUP, '[bot] stop b', RUNS, ...TO_THE_DROP, ...TO_THE_END]);
    expect(saves.filter(s => s.chain)).toEqual([]);
  });

  it('a backup that fails in pg_restore: saysAgain and failedAt with the whole text, read-only, b stopped', async () => {
    docker.restore = { code: 1, stderr: 'pg_restore: error: could not execute query' };
    const r = await laneRestore();
    const dump = r.steps.preRestoreDump;
    const why = 'pg_restore exited with code 1: pg_restore: error: could not execute query';
    expect(r).toEqual({
      success: false,
      error: `Restore failed: ${why}. The write fence stays on, the bot stays in maintenance, and the other stopped instances stay stopped (Bot b), so nothing writes to a database that may be missing or partial; the database is READ-ONLY and no longer refuses connections; press Run the main here again, which restores ${FILE} again: the pre-restore dump ${dump} holds the database as it was`,
      steps: { ...NO_STEPS, stopped: ['b'], preRestoreDump: DUMP, botState: 'maintenance' },
      saysAgain: true,
      failedAt: 'pg_restore',
    });
    expect(whole(h.log)).toEqual([RUNS, ...READ_BACKUP, '[bot] stop b', RUNS, ...TO_THE_DROP,
      'exec bota-fleet-postgres psql -X -U dbm_admin -d postgres -tA -v ON_ERROR_STOP=1 -c SELECT #5940d170e0', ...HBA_GONE]);
    expect(stored().fleetRestoreError).toEqual({
      file: FILE, at: expect.any(String), doubt: true, asWas: { dump, file: FILE },
      text: `Restore of ${FILE} failed: ${why}. The database may hold a partial restore; its write fence stays on (the pre-restore dump is ${dump}); press Run the main here again, which restores ${FILE} again, before the bot relies on it`,
    });
    expect(saves.filter(s => s.chain)).toEqual([]);
  });
});

/** The saves of a restore as its chain and its notice changed, a save that changed neither left out. */
const trail = () => {
  const rows = saves.map(s => ({ chain: s.chain, notice: s.notice }));
  return rows.filter((row, i) => i === 0 || JSON.stringify(row) !== JSON.stringify(rows[i - 1]));
};
const noticeOf = (over: Record<string, unknown>) => ({ file: FILE, at: expect.any(String), doubt: true, ...over });
const FIRST = noticeOf({ text: PENDING(), beforeDrop: true });
const second = (dump: string) => noticeOf({ text: PENDING(` (the pre-restore dump is ${dump})`), asWas: { dump, file: FILE } });

describe('M10-18A 3: the drop is sent after the save of the second notice returned', () => {
  /** The return of each save of the notice, in the log of the calls. */
  const watchReturns = () => {
    const real = containerManager.updateInstanceFleetRestoreError as any;
    vi.spyOn(containerManager, 'updateInstanceFleetRestoreError').mockImplementation(((...a: any[]) => {
      real(...a);
      h.log.push(`[notice] saved ${a[1]?.text ?? 'none'}`);
    }) as any);
  };
  const expectNext = (dump: string) => {
    const drop = dockerLine('DROP DATABASE');
    expect(drop).toBeGreaterThan(0);
    expect(h.log[drop - 1]).toBe(`[notice] saved ${PENDING(` (the pre-restore dump is ${dump})`)}`);
  };

  it('the present route: nothing stands between the two, and the registry holds that notice at the drop', async () => {
    watchReturns();
    let atDrop: any;
    claimDb.onDrop = () => { atDrop = stored().fleetRestoreError; };
    const r = await restore();
    expect(r.success).toBe(true);
    expectNext(r.steps.preRestoreDump);
    expect(atDrop).toEqual(second(r.steps.preRestoreDump));
  });

  it('with a chain: the same, and the record at the drop has the step restore and the name of the backup made before', async () => {
    watchReturns();
    let atDrop: any;
    claimDb.onDrop = () => { atDrop = stored(); };
    const r = await operate();
    expect(r.error).toBeUndefined();
    expectNext(r.steps.preRestoreDump);
    expect(atDrop.fleetRestoreError).toEqual(second(r.steps.preRestoreDump));
    expect(atDrop.chain).toEqual(chainOf({ step: 'restore', restore: { file: FILE, safety: r.steps.preRestoreDump } }));
  });
});

describe('M10-18A 4: the save of the second notice is refused, so nothing is dropped', () => {
  const REFUSED = (why: string) => `The restore could not record the name of its safety dump before dropping the database, so the restore was refused${RESET_ONLY}: ${why}`;
  const expectBack = (r: any, why: string) => {
    expect(r).toEqual({ success: false, error: REFUSED(why), steps: { ...NO_STEPS, stopped: ['b'], restarted: ['b'], preRestoreDump: DUMP, botState: 'off' } });
    expect(claimDb.dropSeen).toBe(false);
    expect(readOnlyLifted()).toBe(true);
    expect(fenceOwners.size).toBe(0);
    expect(starts()).toEqual(['[bot] start b']);
    expect(stored().fleetRestoreError).toEqual(EARLIER);
    expect([held('a'), held('b'), isFleetBackupBusy('a')]).toEqual([false, false, false]);
  };
  /** A save that stores the second notice and then throws, which the write helper does not do. */
  const storesThenThrows = () => {
    const real = containerManager.updateInstanceFleetRestoreError as any;
    vi.spyOn(containerManager, 'updateInstanceFleetRestoreError').mockImplementation(((...a: any[]) => {
      real(...a);
      if (isSecond({ notice: a[1] })) throw new Error(ENOSPC);
    }) as any);
  };
  beforeEach(() => {
    share('b', ['botb-app']);
    patchRegistry('a', { fleetRestoreError: EARLIER });
  });

  it('before the rename: the fence is lifted, b runs again and the earlier notice is back', async () => {
    refuseSave = isSecond;
    expectBack(await restore(), ENOSPC);
    expect(refused).toHaveLength(1);
  });

  it('a made-up save that stores and then throws: the same, the earlier notice written back over the stored one', async () => {
    storesThenThrows();
    expectBack(await restore(), ENOSPC);
    expect(saves.filter(isSecond)).toHaveLength(1);
  });

  it('with a chain, before the rename: the step of the record is backup', async () => {
    refuseSave = isSecond;
    expectBack(await operate(), ENOSPC);
    expect(refused.map(s => s.chain?.step)).toEqual(['restore']);
    expect(stored().chain).toMatchObject({ id: ID, step: 'backup' });
  });

  it('with a chain, stored and then thrown: the earlier notice and the step backup come back in one save', async () => {
    storesThenThrows();
    expectBack(await operate(), ENOSPC);
    expect(trail().slice(-2).map(s => [s.chain.step, s.notice])).toEqual([['restore', second(saves.find(isSecond)!.notice.asWas.dump)], ['backup', EARLIER]]);
  });

  it('a folder whose flush fails after the rename: the save returns, so the restore goes on to its end', async () => {
    const real = containerManager.updateInstanceFleetRestoreError as any;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    vi.spyOn(containerManager, 'updateInstanceFleetRestoreError').mockImplementation(((...a: any[]) => {
      if (!isSecond({ notice: a[1] })) return real(...a);
      // On Windows the helper flushes no folder.
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      h.folderFails = true;
      try {
        return real(...a);
      } finally {
        h.folderFails = false;
        Object.defineProperty(process, 'platform', platform);
      }
    }) as any);
    expect(await restore()).toEqual({ success: true, steps: STEPS({ stopped: ['b'], restarted: ['b'] }) });
    expect(vi.mocked(console.warn)).toHaveBeenCalledWith('[Store] instances.json was written, but its folder could not be flushed (EIO): a power cut right now could lose a new file or bring back the text from before.');
    expect(stored().fleetRestoreError).toBeUndefined();
  });
});

const W = { machine: 'new.example', host: 'new.example', port: 5434, generation: 9, own: 5, since: null, at: '2026-10-29T10:00:00.000Z', cert: COPY_PEM };
const PUSH = { at: '2026-10-30T09:00:00.000Z', safetyDump: 'pre-receive-x.dump', generation: 4 };
/** Another machine is on record as the main that replaced this database, and it does not answer. */
const replacedMain = () => {
  patchRegistry('a', { fleetLogin: { password: 'ownpass' }, fleetDb: { ...stored().fleetDb, replacedBy: W } });
  vi.spyOn(fleetJoin, 'mainCertificate').mockResolvedValue({ ok: true, pem: COPY_PEM } as any);
  vi.spyOn(fleetJoin, 'ensureClientImage').mockResolvedValue(null);
  return vi.spyOn(fleetJoin, 'peerProbe').mockResolvedValue({ kind: 'unreachable', reason: 'connection refused' } as any);
};
const restoreReplaced = async () => {
  const asked = await restore();
  expect(asked.confirm?.kind).toBe('replaced');
  quiet();
  return restore({ replaced: asked.confirm.text });
};
const STORED_MOVE = { mode: 'push', phase: 'done', at: '2026-12-01T00:00:00.000Z', machine: 'm', generation: 3 };
/** A push into this database did not finish. The run-again target comes on record after the restore read the bot, so only the stored record has it. */
const unfinishedPush = () => {
  patchRegistry('a', { fleetDb: { ...stored().fleetDb, pushBroken: PUSH } });
  claimDb.generation = { generation: 8, machine: 'pusher', since: null };
  h.onCall = (line) => {
    if (line.includes('pg_dump')) patchRegistry('a', { fleetDb: { ...stored().fleetDb, handover: { ...STORED_MOVE, runAgainGeneration: 7 } } });
  };
};
/** What refuses Running, as each save after the drop leaves it; a save that changes nothing of it is left out. */
const stands = (s: Saved) => ({ notice: !!s.notice, replacedBy: !!s.replacedBy, pushBroken: !!s.pushBroken, runAgain: s.runAgain ?? null });
const standing = () => {
  const rows = saves.slice(saves.findIndex(isSecond)).map(s => JSON.stringify(stands(s)));
  return rows.filter((row, i) => row !== rows[i - 1]).map(row => JSON.parse(row));
};
const NOTHING_STANDS = { notice: false, replacedBy: false, pushBroken: false, runAgain: null };
const fromGenWrite = () => claimDb.genEvents.slice(claimDb.genEvents.indexOf('gen-write'));

describe('M10-18A 5: a good end clears everything that refuses Running in one save', () => {
  beforeEach(() => { share('b', ['botb-app']); });

  it('after an unfinished push: the floor is lowered first, one save ends the notice, the push and its stored target, then the marks', async () => {
    unfinishedPush();
    const r = await restore();
    expect(r.error).toBeUndefined();
    expect(r.warning).toBeUndefined();
    expect(standing()).toEqual([{ notice: true, replacedBy: false, pushBroken: true, runAgain: 7 }, NOTHING_STANDS]);
    expect(fromGenWrite()).toEqual(['gen-write', 'state-lower', 'cleared', 'state-clear', 'mark-clear']);
    expect(stored().fleetDb.handover).toEqual(STORED_MOVE);
  });

  it('on a replaced main: one save ends the notice and the record of that machine', async () => {
    replacedMain();
    const r = await restoreReplaced();
    expect(r.error).toBeUndefined();
    expect(r.warning).toBeUndefined();
    expect(r.steps.replacedEnded).toBe('new.example');
    expect(standing()).toEqual([{ notice: true, replacedBy: true, pushBroken: false, runAgain: null }, NOTHING_STANDS]);
    expect(fromGenWrite()).toEqual(['gen-write', 'cleared', 'state-clear']);
  });

  it('the lane after an unfinished push: no floor is lowered, and one save ends the notice, the push and its target', async () => {
    inMaintenance();
    unfinishedPush();
    expect((await laneRestore()).success).toBe(true);
    expect(standing()).toEqual([{ notice: true, replacedBy: false, pushBroken: true, runAgain: 7 }, NOTHING_STANDS]);
    expect(fromGenWrite()).toEqual(['gen-write', 'cleared', 'state-clear', 'mark-clear']);
  });

  it('a floor that is not lowered: the notice goes, the push and its target stay with today\'s warning, and the restore is finished in the cluster', async () => {
    unfinishedPush();
    claimDb.fail = 'lower';
    const r = await restore();
    expect(r.success).toBe(true);
    expect(r.warning).toBe(`the push that did not finish stays recorded (the generation kept with the restore record could not be lowered to ${r.steps.generation}: ERROR:  connection reset by peer), so Running stays refused: restore ${FILE} again`);
    expect(standing()).toEqual([{ notice: true, replacedBy: false, pushBroken: true, runAgain: 7 }, { ...NOTHING_STANDS, pushBroken: true, runAgain: 7 }]);
    expect(fromGenWrite()).toEqual(['gen-write', 'state-lower', 'cleared', 'state-clear']);
    expect(starts()).toEqual(['[bot] start b']);
  });

  describe('15.3: the save is refused', () => {
    beforeEach(() => { refuseSave = next => claimDb.dropSeen && !next.notice; });

    it('after an unfinished push: the one save held all of it, all of it stands, b starts, and the warning says what to do', async () => {
      unfinishedPush();
      const r = await restore();
      expect(refused.map(stands)).toEqual([NOTHING_STANDS]);
      expect(r).toEqual({
        success: true, steps: expect.objectContaining({ restored: true, stopped: ['b'], restarted: ['b'] }),
        warning: 'the notice of this restore could not be cleared, so the push that did not finish is still recorded and Running stays refused: dismiss the notice on the Database screen, which keeps the restored data and ends the record of that push',
      });
      expect(stands(savedOf(registryFile()))).toEqual({ notice: true, replacedBy: false, pushBroken: true, runAgain: 7 });
      expect(stored().fleetRestoreError).toMatchObject({ file: FILE, doubt: false, pushUndone: r.steps.generation });
      expect(fromGenWrite()).toEqual(['gen-write', 'state-lower']);
    });

    it('on a replaced main: the same for the record of that machine', async () => {
      replacedMain();
      const r = await restoreReplaced();
      expect(refused.map(stands)).toEqual([NOTHING_STANDS]);
      expect(r.success).toBe(true);
      expect(r.warning).toBe('the notice that this restore had not finished could not be cleared (dismiss it on the Database screen). new.example stays recorded as the main that replaced this database, and Running stays refused, until a restore ends without a notice or you dismiss the notice and press Keep this machine as the main');
      expect(r.steps.replacedEnded).toBeUndefined();
      expect(stands(savedOf(registryFile()))).toEqual({ notice: true, replacedBy: true, pushBroken: false, runAgain: null });
      expect(fromGenWrite()).toEqual(['gen-write']);
      expect(starts()).toEqual(['[bot] start b']);
    });
  });

  /** The stored record at the first call to docker that has `word`. */
  const recordAt = (word: string) => {
    const before = h.onCall;
    const seen: Saved[] = [];
    h.onCall = (line) => { before?.(line); if (line.includes(word)) seen.push(savedOf(registryFile())); };
    return seen;
  };

  it('15.5: a cut after the floor was lowered leaves the notice and the push on record', async () => {
    unfinishedPush();
    const seen = recordAt('smdb_manager.restore_state SET (generation, machine, since)');
    expect((await restore()).success).toBe(true);
    expect(seen.map(stands)).toEqual([{ notice: true, replacedBy: false, pushBroken: true, runAgain: 7 }]);
  });

  it.each([
    ['an unfinished push', async () => { unfinishedPush(); return restore; }],
    ['a replaced main', async () => { replacedMain(); return restoreReplaced; }],
  ] as Array<[string, () => Promise<() => Promise<any>>]>)('16.5: a cut behind that save leaves nothing of %s on record, before the marks in the cluster and before b starts', async (_name, setup) => {
    const go = await setup();
    const atMark = recordAt('SET pending = false');
    const atStart: Saved[] = [];
    onStart = () => { atStart.push(savedOf(registryFile())); };
    expect((await go()).success).toBe(true);
    expect(atMark.map(stands)).toEqual([NOTHING_STANDS]);
    expect(atStart.map(stands)).toEqual([NOTHING_STANDS]);
  });

  describe('with a chain', () => {
    it('each save of a good restore: the ids before each stop, the step with the notice, the step return with the clearing', async () => {
      share('c', ['botc-copy'], copyOf('c'));
      const r = await operate();
      expect(r.error).toBeUndefined();
      const dump = r.steps.preRestoreDump;
      const safety = { file: FILE, stopped: ['b'], copies: ['c'], safety: dump };
      expect(trail()).toEqual([
        { chain: chainOf(), notice: undefined },
        { chain: chainOf({ step: 'backup' }), notice: undefined },
        { chain: chainOf({ step: 'backup', restore: { file: FILE, stopped: ['b'] } }), notice: undefined },
        { chain: chainOf({ step: 'backup', restore: { file: FILE, stopped: ['b'], copies: ['c'] } }), notice: undefined },
        { chain: chainOf({ step: 'backup', restore: { file: FILE, stopped: ['b'], copies: ['c'] } }), notice: FIRST },
        { chain: chainOf({ step: 'restore', restore: safety }), notice: second(dump) },
        { chain: chainOf({ step: 'return', restore: safety }), notice: undefined },
      ]);
    });

    it('a missing database: the record says that there was none to back up', async () => {
      docker.overrides.unshift({ match: a => a.join(' ').includes('FROM pg_database WHERE datname'), answer: { ok: true, stdout: '0\n' } });
      const r = await operate();
      expect(r.error).toBeUndefined();
      expect(saves.find(isSecond)!.chain).toEqual(chainOf({ step: 'restore', restore: { file: FILE, stopped: ['b'], safety: null } }));
    });

    it('a failure after the drop writes its notice and no step', async () => {
      claimDb.fail = 'ensure';
      const r = await operate();
      expect(r.error).toMatch(/^Restore failed: could not recreate the database: ERROR: {2}permission denied to create role\./);
      expect(stored().chain).toEqual(saves.find(isSecond)!.chain);
      expect(stored().chain.step).toBe('restore');
      expect(stored().fleetRestoreError.text).toContain('could not recreate the database');
      expect(fenceOwners.has(CONTAINER)).toBe(true);
    });

    it('the clearing on a replaced main with an unfinished push that came on record meanwhile: the step goes in the same save', async () => {
      h.onCall = (line) => { if (line.includes('pg_dump')) patchRegistry('a', { fleetDb: { ...stored().fleetDb, pushBroken: PUSH } }); };
      const r = await operate();
      expect(r.error).toBeUndefined();
      const last = saves.find((s, i) => i > saves.findIndex(isSecond) && !s.notice)!;
      expect([stands(last), last.chain.step]).toEqual([NOTHING_STANDS, 'return']);
    });
  });

  describe('updateInstanceFleetRestoreError with one more change', () => {
    const update = containerManager.updateInstanceFleetRestoreError as any;
    const toReturn = (inst: any) => { inst.chain = { ...inst.chain, step: 'return' }; };

    it('a clearing without a notice on record still saves it', () => {
      openChain();
      saves = [];
      update('a', null, toReturn);
      expect(saves.map(s => [s.chain.step, s.notice])).toEqual([['return', undefined]]);
    });

    it('a notice and the change go in one save', () => {
      openChain();
      saves = [];
      update('a', EARLIER, toReturn);
      expect(saves.map(s => [s.chain.step, s.notice])).toEqual([['return', EARLIER]]);
    });

    it('a change that throws saves nothing', () => {
      openChain();
      const before = fs.readFileSync(registryFile(), 'utf-8');
      expect(() => update('a', EARLIER, () => { throw new Error('closed'); })).toThrow('closed');
      expect(fs.readFileSync(registryFile(), 'utf-8')).toBe(before);
    });

    it('a bot that is gone throws, since a step that was not saved is never taken as saved', () => {
      expect(() => update('nobody', null, toReturn)).toThrow();
      expect(() => update('nobody', EARLIER, toReturn)).toThrow();
    });

    it('without a change and without a notice nothing is saved, as today', () => {
      saves = [];
      update('a', null);
      update('nobody', null);
      expect(saves).toEqual([]);
    });
  });
});

describe('M10-18A 6: the step tells whether the data was dropped, also after an earlier restore that failed', () => {
  it('the new notice has no mark beforeDrop, and the step reads backup until the save before the drop', async () => {
    const asWas = { dump: 'pre-restore-2026-12-18T00-00-00-000Z.dump', file: EARLIER.file };
    patchRegistry('a', { fleetRestoreError: { ...EARLIER, doubt: true, asWas } });
    let atFence: any;
    h.onCall = (line) => { if (line.includes('ALTER SYSTEM SET default_transaction_read_only')) atFence ??= stored(); };
    const r = await operate();
    expect(r.error).toBeUndefined();
    expect(atFence.fleetRestoreError).toEqual(noticeOf({ text: PENDING(), asWas }));
    expect(atFence.chain).toEqual(chainOf({ step: 'backup' }));
    expect(saves.find(isSecond)!.chain.step).toBe('restore');
  });
});

describe('M10-18A 7: the manager is told to stop', () => {
  let told = false;
  const tellAt = (word: string) => { h.onCall = (line) => { if (line.includes(word)) told = true; }; };
  beforeEach(() => {
    told = false;
    vi.spyOn(containerManager, 'isShuttingDown').mockImplementation(() => told);
  });
  const nothingChanged = () => {
    expect(stops()).toEqual([]);
    expect(starts()).toEqual([]);
    expect(saves.filter(s => s.notice?.text !== stored().fleetRestoreError?.text)).toEqual([]);
    expect(claimDb.genEvents).toEqual([]);
    expect(dockerLine('ALTER SYSTEM SET')).toBe(-1);
    expect(claimDb.dropSeen).toBe(false);
    expect([held('a'), held('b'), isFleetBackupBusy('a')]).toEqual([false, false, false]);
  };
  const undone = () => {
    expect(starts()).toEqual(['[bot] start b']);
    expect(h.log.filter(l => l === 'start botc-copy')).toHaveLength(1);
    expect(claimDb.dropSeen).toBe(false);
    expect(saves.filter(isSecond)).toEqual([]);
    expect(readOnlyLifted()).toBe(true);
    expect(fenceOwners.size).toBe(0);
    expect(claimDb.restoreState?.pending).toBe(false);
    expect(stored().fleetRestoreError).toEqual(EARLIER);
    expect([held('a'), held('b'), isFleetBackupBusy('a')]).toEqual([false, false, false]);
  };

  it('before the restore: refused as today, for the lane too', async () => {
    told = true;
    expect(await restore()).toEqual({ success: false, error: containerManager.SHUTDOWN_REFUSAL, steps: NO_STEPS });
    expect(await containerManager.withExternalBotOp('a', LANE, () => fleetBackup.restoreUnderLane('a', FILE, LANE))).toEqual({ success: false, error: containerManager.SHUTDOWN_REFUSAL, steps: NO_STEPS });
    expect(h.log).toEqual([]);
  });

  it.each([
    ['4.4: while its database is started', ' up -d ', true],
    ['5.4: while the login is read', '[login] read', false],
    ['6.4: while the backup is read', 'pg_restore -l', false],
    ['6.4: while the manager\'s rows in the backup are read', '--data-only -n smdb_manager', true],
  ])('%s: it ends at the begin of the second half, nothing was changed, and a database that it started is stopped again', async (_name, word, down) => {
    othersUp();
    patchRegistry('a', { fleetRestoreError: EARLIER });
    if (down) docker.running[CONTAINER] = false;
    tellAt(word);
    const r = await restore();
    expect(told).toBe(true);
    expect(r).toEqual({ success: false, error: STOPPING(', and nothing was changed'), steps: { ...NO_STEPS, botState: 'off' } });
    nothingChanged();
    expect(docker.running[CONTAINER]).toBe(!down);
  });

  it('2.4: while the machine that replaced this main is asked, after the yes: nothing was changed', async () => {
    share('b', ['botb-app']);
    const probe = replacedMain();
    const asked = await restore();
    quiet();
    probe.mockImplementation(async () => { told = true; return { kind: 'unreachable', reason: 'connection refused' } as any; });
    const r = await restore({ replaced: asked.confirm.text });
    expect(told).toBe(true);
    expect(r.error).toBe(STOPPING(', and nothing was changed'));
    nothingChanged();
    expect(stored().fleetDb.replacedBy).toEqual(W);
  });

  it.each([
    ['7.4: between two stops', () => { onStop = (id) => { if (id === 'b') told = true; }; }],
    ['8.4: while the database is fenced', () => tellAt('ALTER SYSTEM SET default_transaction_read_only')],
    ['9.4: during the backup made before', () => tellAt('pg_dump')],
    ['10.4: while the restore list is written, the last call before the save', () => tellAt('/tmp/smdb-restore.list')],
  ])('%s: refused before the drop and everything undone, and the answer does not say that nothing was changed', async (_name, tell) => {
    othersUp();
    patchRegistry('a', { fleetRestoreError: EARLIER });
    tell();
    const r = await restore();
    expect(told).toBe(true);
    expect(r).toEqual({ success: false, error: STOPPING(RESET_ONLY), steps: { ...NO_STEPS, stopped: ['b'], restarted: ['b'], preRestoreDump: DUMP, botState: 'off' } });
    undone();
  });

  it('with a chain, during the backup made before: the same, and the step of the record is backup', async () => {
    othersUp();
    patchRegistry('a', { fleetRestoreError: EARLIER });
    tellAt('pg_dump');
    expect((await operate()).error).toBe(STOPPING(RESET_ONLY));
    undone();
    expect(stored().chain).toMatchObject({ id: ID, step: 'backup' });
  });

  it('just before the drop, after the save: the restore goes on to its end', async () => {
    share('b', ['botb-app']);
    tellAt('DROP DATABASE');
    expect(await restore()).toEqual({ success: true, steps: STEPS({ stopped: ['b'], restarted: ['b'] }) });
  });

  it.each([['while the backup is read', 'pg_restore -l'], ['during the backup made before', 'pg_dump'], ['while the restore list is written', '/tmp/smdb-restore.list']])('the lane goes on, told %s', async (_name, word) => {
    share('b', ['botb-app']);
    inMaintenance();
    tellAt(word);
    expect(await laneRestore()).toEqual({ success: true, steps: STEPS({ stopped: ['b'], restarted: ['b'], botState: 'maintenance' }) });
    expect(told).toBe(true);
  });

  it('ruling 3: after the yes to the set-aside and before it: the damaged volume stays in use', async () => {
    damaged = true;
    vi.mocked(containerManager.isShuttingDown).mockImplementation(() => containerManager.isBotBusy('a') !== null);
    const before = stored();
    expect(await restore({ setAside: true })).toEqual({ success: false, error: STOPPING(', and nothing was changed'), steps: NO_STEPS });
    const { lastWork, failedWork: _failed, ...after } = stored();
    expect({ ...after, fleetDb: { ...after.fleetDb, password: before.fleetDb.password } }).toEqual(before);
    expect(lastWork).toMatchObject({ kind: 'restore', outcome: 'bad', text: 'Bot a was not restored: the manager is shutting down; restore again once it is back up.' });
    expect(h.log.filter(l => l.startsWith('stop '))).toEqual([]);
    expect(isFleetBackupBusy('a')).toBe(false);
  });
});

describe('M10-18A BA: while the new database is empty, a restore that ends before the drop starts none of the others', () => {
  let asideNotice: any;
  const TAIL = () => `. ${asideOf(oldVolume)}`;
  /** The volume set aside by a restore that then could not read the backup; b, the copy of c, and d run on the new, empty database. */
  beforeEach(async () => {
    share('b', []);
    share('c', [], copyOf('c'));
    share('d', []);
    damaged = true;
    claimDb.fail = 'toc';
    expect((await restore({ setAside: true })).success).toBe(false);
    claimDb.fail = null;
    asideNotice = stored().fleetRestoreError;
    expect(asideNotice.aside).toBe(true);
    Object.assign(h.live, { b: ['botb-app'], c: ['botc-copy'], d: [] });
    claimDb.tables = 'f|f|f|f|f';
    quiet();
  });
  const expectStay = (r: any, error: string, stopped: string[]) => {
    expect(r.success).toBe(false);
    expect(r.error).toBe(error);
    expect(r.steps.stopped).toEqual(stopped);
    expect(r.steps.restarted).toEqual([]);
    expect(starts()).toEqual([]);
    expect(h.log.filter(l => l === 'start botc-copy')).toHaveLength(1);
    expect(claimDb.dropSeen).toBe(false);
    expect(fenceOwners.size).toBe(0);
    expect(['a', 'b', 'c', 'd'].map(held)).toEqual([false, false, false, false]);
    expect(isFleetBackupBusy('a')).toBe(false);
  };

  it.each([
    ['7.3: another bot does not stop', () => { h.live.d = ['botd-app']; stopFails.d = 'no route to it'; }, 'Could not stop instance Bot d: no route to it'],
    ['7.3: docker is silent on another bot', () => { h.live.d = null; }, 'Docker could not say whether instance Bot d is running, so the restore was refused'],
    ['8.3: the first notice is refused', () => { refuseSave = next => next.notice?.text === PENDING(); }, `The restore could not be recorded before the database was fenced, so the restore was refused: ${ENOSPC}`],
    ['8.3: the fence is refused', () => { docker.overrides.unshift({ match: a => a.join(' ').includes('ALTER SYSTEM SET default_transaction_read_only'), answer: { ok: false, stderr: 'ERROR:  could not write to the file' } }); }, 'Could not fence the database for the restore: ERROR:  could not write to the file'],
    ['9.3: the backup made before fails', () => { docker.dumps = [{ code: 1, stderr: 'pg_dump: error: query failed' }]; }, 'Pre-restore dump failed, restore refused: pg_dump exited with code 1: pg_dump: error: query failed'],
    ['9.3: the restore record is refused', () => { claimDb.fail = 'state'; }, "The database's generation could not be kept before the drop, so the restore was refused: ERROR:  could not write to file"],
    ['10.3: the second notice is refused', () => { refuseSave = isSecond; }, `The restore could not record the name of its safety dump before dropping the database, so the restore was refused: ${ENOSPC}`],
    ['10.4: the manager is told to stop', () => {
      let told = false;
      vi.spyOn(containerManager, 'isShuttingDown').mockImplementation(() => told);
      h.onCall = (line) => { if (line.includes('/tmp/smdb-restore.list')) told = true; };
    }, STOPPING('')],
  ] as Array<[string, () => void, string]>)('%s: the copy starts, b stays stopped and is named, the notice keeps its mark', async (_name, setup, why) => {
    setup();
    expectStay(await restore(), `${why}${EMPTY_STAY('Bot b')}${TAIL()}`, ['b']);
    expect(stored().fleetRestoreError).toEqual(asideNotice);
  });

  const startedOutside = (answer: string[] | null) => {
    h.onCall = (line) => { if (line.includes('pg_dump')) { h.onCall = null; h.live.b = answer; } };
  };

  it('b is started outside during the backup made before: it is told as running and not as left stopped; d, which is down, is named', async () => {
    h.live.d = ['botd-app'];
    startedOutside(['botb-app']);
    expectStay(await restore(), `An instance sharing the database was started outside the manager during the restore, so the restore was refused: botb-app runs now; stop it and keep it stopped (also from CasaOS) until the restore ends, then retry${EMPTY_STAY('Bot d')}${TAIL()}`, ['b', 'd']);
  });

  it('docker does not say after the backup made before whether b runs: the answer does not say that it is stopped', async () => {
    startedOutside(null);
    expectStay(await restore(), `Docker could not say whether an instance sharing the database was started during the restore, so the restore was refused: retry in a moment; the restore stopped these bots, which use the same database, and the manager can't confirm that they are still stopped: Bot b; keep them stopped while the new database is empty, and start them by hand once a backup is restored${TAIL()}`, ['b']);
  });

  it.each([
    ['still runs its container', ['botd-app'], 'docker still runs botd-app after the stop'],
    ['does not answer', null, "docker did not answer after the stop, so the manager can't confirm they stopped"],
  ] as Array<[string, string[] | null, string]>)('the record of d says stopped, and after the stop by name docker %s: d is not told as left stopped, b is', async (_name, after, why) => {
    h.live.d = ['botd-app'];
    stopFails.d = 'Bot is not running';
    docker.overrides.unshift({ match: a => a[0] === 'stop' && a[1] === 'botd-app', answer: () => { h.live.d = after; return { ok: false, stderr: 'Error response from daemon: cannot stop container' }; } });
    expectStay(await restore(), `Could not stop instance Bot d: its record says stopped while docker ran botd-app, and ${why}; the restore was refused${EMPTY_STAY('Bot b')}${TAIL()}`, ['b', 'd']);
  });

  it('an exception before the drop: nobody is started and b is named', async () => {
    h.onCall = (line) => { if (line.includes('/tmp/smdb-restore.list')) { h.onCall = null; throw new Error('docker crashed'); } };
    const thrown: any = await restore().catch(err => err);
    expect(thrown.message).toBe(`docker crashed${EMPTY_STAY('Bot b')}`);
    expect(starts()).toEqual([]);
    expect(h.log.filter(l => l === 'start botc-copy')).toHaveLength(1);
    expect(stored().fleetRestoreError).toEqual(asideNotice);
  });

  it('a name that is also a secret of the bot is replaced in the new sentence', async () => {
    patchRegistry('b', { displayName: 'sekret-name-of-b' });
    envManager.setEnvVars('a', { API_TOKEN: 'sekret-name-of-b' });
    claimDb.fail = 'state';
    expectStay(await restore(), `The database's generation could not be kept before the drop, so the restore was refused: ERROR:  could not write to file${EMPTY_STAY('***')}${TAIL()}`, ['b']);
  });

  it('two bots that were stopped are both named', async () => {
    h.live.d = ['botd-app'];
    claimDb.fail = 'state';
    const r = await restore();
    expectStay(r, `The database's generation could not be kept before the drop, so the restore was refused: ERROR:  could not write to file${EMPTY_STAY('Bot b, Bot d')}${TAIL()}`, ['b', 'd']);
  });

  it('a list of bots that does not read at that moment does not start b: the mark is the one the restore began with', async () => {
    h.live.d = ['botd-app'];
    stopFails.d = 'no route to it';
    onStop = (id) => { if (id === 'd') breakRegistry(); };
    const r = await restore();
    mendRegistry();
    expectStay(r, `Could not stop instance Bot d: no route to it${EMPTY_STAY('Bot b')}`, ['b']);
    expect(stored().fleetRestoreError).toEqual(asideNotice);
  });

  it('with a chain: the same, and the record keeps the ids of what was stopped', async () => {
    refuseSave = isSecond;
    const r = await operate();
    expect(r.error.startsWith(`The restore could not record the name of its safety dump before dropping the database, so the restore was refused: ${ENOSPC}${EMPTY_STAY('Bot b')}`)).toBe(true);
    expect(starts()).toEqual([]);
    expect(stored().fleetRestoreError).toEqual(asideNotice);
    expect(stored().chain).toMatchObject({ step: 'backup', restore: { file: FILE, stopped: ['b'], copies: ['c'] } });
  });

  it('a restore that ends well starts the copy and b', async () => {
    const r = await restore();
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    expect(starts()).toEqual(['[bot] start b']);
    expect(h.log.filter(l => l === 'start botc-copy')).toHaveLength(1);
    expect(stored().fleetRestoreError).toBeUndefined();
  });
});

describe('M10-18A ruling 11: the id of each bot and each copy is saved before its stop', () => {
  /** What docker shows of the record at each stop. */
  const atStops = () => {
    const seen: Array<[string, any]> = [];
    onStop = (id) => { seen.push([id, stored().chain?.restore]); };
    h.onCall = (line) => { if (line.startsWith('stop ')) seen.push([line, stored().chain?.restore]); };
    return seen;
  };

  it('docker\'s list decides: only the copy runs: copies; the app runs beside its copy: stopped', async () => {
    othersUp();
    share('d', ['botd-app', 'botd-copy'], copyOf('d'));
    const seen = atStops();
    const r = await operate();
    expect(r.error).toBeUndefined();
    expect(seen).toEqual([
      ['b', { file: FILE, stopped: ['b'] }],
      ['c', { file: FILE, stopped: ['b'], copies: ['c'] }],
      ['stop botc-copy', { file: FILE, stopped: ['b'], copies: ['c'] }],
      ['d', { file: FILE, stopped: ['b', 'd'], copies: ['c'] }],
    ]);
    expect(r.steps.stopped).toEqual(['b', 'd']);
  });

  it('a save that is refused: that bot is not stopped, the ones before it are brought back, and nothing was fenced', async () => {
    othersUp();
    share('d', ['botd-app']);
    refuseSave = next => next.chain?.restore?.stopped?.includes('d');
    const r = await operate();
    expect(r.success).toBe(false);
    expect(r.error).toContain(ENOSPC);
    expect(stops()).toEqual(['[bot] stop b', '[bot] stop c']);
    expect(h.live.d).toEqual(['botd-app']);
    expect(starts()).toEqual(['[bot] start b']);
    expect(h.log.filter(l => l === 'start botc-copy')).toHaveLength(1);
    expect(dockerLine('ALTER SYSTEM SET')).toBe(-1);
    expect(saves.filter(s => s.notice)).toEqual([]);
  });

  it('the present route keeps the same list on a chain of its own', async () => {
    othersUp();
    let atStop: any;
    onStop = (id) => { if (id === 'c') atStop = savedOf(registryFile()).chain; };
    expect((await restore()).success).toBe(true);
    expect(atStop).toMatchObject({ kind: 'restore', step: 'backup', restore: { file: FILE, stopped: ['b'], copies: ['c'] } });
  });
});

describe('M10-18A ruling 1: an exception after the drop and before the restore has ended leaves the database read-only', () => {
  const passwordOf = () => decodeURIComponent(new URL(envManager.getEnvVars('a').DATA_BACKEND_URL).password);
  const crashAt = (word: string, text: string) => {
    h.onCall = (line) => { if (line.includes(word)) { h.onCall = null; throw new Error(text); } };
  };
  beforeEach(othersUp);

  it.each([
    ['11.3: the drop', 'DROP DATABASE'],
    ['12.3: pg_restore', '--no-owner'],
    ['13.3: the raise of the claims', "setval('smdb_data.claim_seq'"],
    ['13.3: the generation', 'INSERT INTO smdb_manager.generation'],
  ])('%s: no lift, the pg_hba lines gone, the warning of a failed restore, the pending notice as it was, and the exception goes on', async (_name, word) => {
    const secret = passwordOf();
    expect(secret.length).toBeGreaterThan(5);
    crashAt(word, `docker crashed with ${secret}`);
    const thrown: any = await restore().catch(err => err);
    expect(readOnlyLifted()).toBe(false);
    expect(fenceOwners.has(CONTAINER)).toBe(true);
    expect(whole(h.log)).toContain(HBA_GONE[0]);
    const { fleetRestoreError: notice, fleetFenceStuck: stuck } = stored();
    const dump = notice.asWas.dump;
    expect(notice).toEqual(second(dump));
    expect(thrown.message).toBe(`docker crashed with ***. The write fence stays on, the bot stays off, and the other stopped instances stay stopped (Bot b), so nothing writes to a database that may be missing or partial; the database is READ-ONLY and no longer refuses connections; with the bot in Maintenance or Off, restore a dump again: the pre-restore dump ${dump} holds the database as it was`);
    expect(stuck).toEqual({ [CONTAINER]: {
      at: expect.any(String), source: 'left', db: { containerName: CONTAINER, user: 'smdb', db: 'smdb', volume: oldVolume },
      text: `The database is READ-ONLY: a restore of ${FILE} failed (docker crashed with ***), so its write fence stays on; the database is READ-ONLY and no longer refuses connections; with the bot in Maintenance or Off, restore a dump again (the pre-restore dump ${dump} holds the database as it was)`,
    } });
    expect(starts()).toEqual([]);
    expect(h.log.filter(l => l === 'start botc-copy')).toHaveLength(1);
    expect(['a', 'b', 'c'].map(held)).toEqual([false, false, false]);
    expect(isFleetBackupBusy('a')).toBe(false);
  });

  it('before the drop: lifted, the copy and b started, and the exception goes on as it was', async () => {
    crashAt('/tmp/smdb-restore.list', 'docker crashed');
    expect((await restore().catch(err => err)).message).toBe('docker crashed');
    expect(starts()).toEqual(['[bot] start b']);
    expect(h.log.filter(l => l === 'start botc-copy')).toHaveLength(1);
    expect(['a', 'b', 'c'].map(held)).toEqual([false, false, false]);
    expect(claimDb.dropSeen).toBe(false);
    expect(readOnlyLifted()).toBe(true);
    expect(fenceOwners.size).toBe(0);
    expect(stored().fleetRestoreError).toBeUndefined();
  });

  it('before the drop, and b does not start again: it is named', async () => {
    onStart = () => { throw new Error('no memory'); };
    crashAt('/tmp/smdb-restore.list', 'docker crashed');
    expect((await restore().catch(err => err)).message).toBe('docker crashed; these instances were stopped and could not be restarted: Bot b (start them by hand)');
  });

  it('while a refusal brings back what was stopped: b, started already, is not started a second time', async () => {
    docker.running[CONTAINER] = false;
    docker.dumps = [{ code: 1, stderr: 'pg_dump: error: query failed' }];
    crashAt(`stop ${CONTAINER}`, 'docker crashed');
    expect((await restore().catch(err => err)).message).toBe('docker crashed');
    expect(starts()).toEqual(['[bot] start b']);
    expect(docker.running[CONTAINER]).toBe(false);
  });

  it('before the drop, and docker crashes at the lift too: the copy and b are started, and the notice of this restore stands', async () => {
    h.onCall = (line) => { if (line.includes('/tmp/smdb-restore.list') || line.includes('ALTER SYSTEM RESET default_transaction_read_only')) throw new Error('docker crashed'); };
    expect((await restore().catch(err => err)).message).toBe('docker crashed; the write fence may still be on');
    expect(starts()).toEqual(['[bot] start b']);
    expect(h.log.filter(l => l === 'start botc-copy')).toHaveLength(1);
    expect(stored().fleetRestoreError).toEqual(FIRST);
  });

  it('before the drop, with nothing to add and the password of the database in the message: the message goes on with stars', async () => {
    const secret = passwordOf();
    expect(secret.length).toBeGreaterThan(5);
    crashAt('/tmp/smdb-restore.list', `docker crashed with ${secret}`);
    const thrown: any = await restore().catch(err => err);
    expect(thrown.message).toBe('docker crashed with ***');
    expect(thrown.cause.message).toBe(`docker crashed with ${secret}`);
  });

  it('the parts called as an operation, a crash before the drop with the password in its message: the replace step throws it with stars', async () => {
    const secret = passwordOf();
    crashAt('/tmp/smdb-restore.list', `docker crashed with ${secret}`);
    const thrown: any = await operate().catch(err => err);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).toMatch(/^docker crashed with \*\*\*/);
    expect(thrown.message).not.toContain(secret);
  });

  it.each([
    ['the plain restore', () => restore()],
    ['the restore of the lane', () => containerManager.withExternalBotOp('a', LANE, () => fleetBackup.restoreUnderLane('a', FILE, LANE))],
  ])('a crash while the backup is read, before the replace step, with the password in its message: %s throws it with stars', async (_name, run) => {
    const secret = passwordOf();
    crashAt('pg_restore -l', `docker crashed with ${secret}`);
    const thrown: any = await (run() as Promise<any>).catch(err => err);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).toBe('docker crashed with ***');
    expect(thrown.cause.message).toBe(`docker crashed with ${secret}`);
  });

  it.each([
    ['failed', false, 'the write fence could not be lifted, so the database stays READ-ONLY (running a restore again with the bot in Maintenance or Off retries the lift)',
      'the write fence could not be lifted or stripped: the database stays READ-ONLY, a restart does not clear it, and running a restore again with the bot in Maintenance or Off retries the lift'],
    ['stripped', true, "the write fence could not be lifted live, so the database is READ-ONLY, and may still refuse the bot's connections, until its container restarts",
      "the write fence could not be lifted live: the database is READ-ONLY, and may still refuse the bot's connections, until its container restarts; dismiss this notice, then start or restart the bot"],
  ] as Array<[string, boolean, string, string]>)('a crash after the lift of a refusal ended %s: the error and the notice tell what that lift left', async (_name, stripped, note, clause) => {
    docker.running[CONTAINER] = false;
    docker.dumps = [{ code: 1, stderr: 'pg_dump: error: query failed' }];
    docker.overrides.unshift(
      { match: a => a.join(' ').includes('ALTER SYSTEM RESET default_transaction_read_only'), answer: { ok: false, stderr: 'ERROR:  could not write to the file' } },
      { match: a => a[0] === 'run' && a.join(' ').includes(':/pgdata'), answer: stripped ? { ok: true, stdout: 'stripped-ro\n' } : { ok: false, stderr: 'sed: read-only file system' } },
    );
    crashAt(`stop ${CONTAINER}`, 'docker crashed');
    expect((await restore().catch(err => err)).message).toBe(`docker crashed; ${note}`);
    expect(starts()).toEqual(['[bot] start b']);
    expect(stored().fleetRestoreError).toMatchObject({ file: FILE, text: `Restore of ${FILE} was refused before the database was dropped, so its data is unchanged, but ${clause}` });
  });

  it('14: at the lift, with all the data in: the lift is tried again, as today, and the pending notice stands', async () => {
    crashAt('ALTER SYSTEM RESET default_transaction_read_only', 'docker crashed');
    expect((await restore().catch(err => err)).message).toBe('docker crashed; the restore stopped these bots and did not start them again: Bot b');
    expect(starts()).toEqual([]);
    expect(fenceOwners.size).toBe(0);
    expect(stored().fleetFenceStuck).toBeUndefined();
    expect(stored().fleetRestoreError).toMatchObject({ file: FILE, doubt: true });
  });
});

describe('M10-18A ruling 2: what was read is compared with the record and the disk before anything is stopped', () => {
  const dumpPath = () => path.join(dumpsDir(), FILE);
  const record = (over: Record<string, unknown>) => patchRegistry('a', { fleetDb: { ...stored().fleetDb, ...over } });
  const TAKEN = 1_766_000_000;
  beforeEach(() => {
    share('b', ['botb-app']);
    fs.utimesSync(dumpPath(), TAKEN, TAKEN);
  });
  const expectRefused = (r: any) => {
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/nothing was changed/);
    expect(stops()).toEqual([]);
    expect(claimDb.genEvents).toEqual([]);
    expect(claimDb.dropSeen).toBe(false);
    expect(dockerLine('ALTER SYSTEM SET')).toBe(-1);
    expect(saves.filter(s => s.notice)).toEqual([]);
    expect(held('a')).toBe(false);
  };

  it.each([
    // With its address in the Database URL too, so that no other check refuses it.
    ['the container', () => {
      record({ containerName: 'bota-other-postgres' });
      envManager.setEnvVars('a', { DATA_BACKEND_URL: envManager.getEnvVars('a').DATA_BACKEND_URL.replace(CONTAINER, 'bota-other-postgres') });
    }],
    ['the volume', () => record({ volume: 'bota-other-data' })],
    ['the user', () => record({ user: 'other' })],
    ['the database', () => record({ db: 'other' })],
    ['the bot, which is gone', () => clearRegistry()],
    ['the size of the backup', () => {
      fs.appendFileSync(dumpPath(), 'more');
      fs.utimesSync(dumpPath(), TAKEN, TAKEN);
    }],
    ['the time of the backup', () => fs.utimesSync(dumpPath(), 1_000_000, 1_000_000)],
    ['the backup, which is gone', () => fs.rmSync(dumpPath())],
  ])('%s is another one than the one read: refused, and nothing was changed', async (_name, change) => {
    expectRefused(await operate(change));
  });

  it('the others are listed anew: one that came meanwhile is stopped and held too', async () => {
    let atFence: boolean[] = [];
    h.onCall = (line) => { if (line.includes('ALTER SYSTEM SET default_transaction_read_only')) atFence = ['a', 'b', 'c'].map(held); };
    const r = await operate(() => share('c', ['botc-app']));
    expect(r.error).toBeUndefined();
    expect(r.steps.stopped).toEqual(['b', 'c']);
    expect(dockerLine('[bot] stop c')).toBeLessThan(dockerLine('ALTER SYSTEM SET default_transaction_read_only'));
    expect(atFence).toEqual([true, true, true]);
    expect(['a', 'b', 'c'].map(held)).toEqual([false, false, false]);
  });

  it('ruling 4: without a proof in hand the second half asks the guard itself, before it stops anything', async () => {
    const r = await operate(() => { db.login = { ok: true, login: { inRecovery: false, canLogin: true, sessions: 0 } }; });
    expectRefused(r);
    expect(r.error).toBe("A restore runs only in maintenance, so it was refused, and nothing was changed: The bot's database login is open although the state is Off; the manager blocks it again within 30 seconds, then retry");
  });

  it('ruling 6: the operation holds the bot itself only in the second half', async () => {
    const at: boolean[] = [];
    claimDb.onToc = () => { at.push(held('a')); };
    h.onCall = (line) => { if (line.includes('ALTER SYSTEM SET default_transaction_read_only')) at.push(held('a')); };
    expect((await operate()).error).toBeUndefined();
    expect(at).toEqual([false, true]);
    expect(held('a')).toBe(false);
  });
});

describe('M10-18A rulings 5 and 9: an open chain and a restore', () => {
  const OTHER = { id: 'chain-other', kind: 'changes', step: 'save', restore: undefined };

  it('a cut save that waits refuses the present route, before anything is asked of docker', async () => {
    share('b', ['botb-app']);
    openChain(OTHER);
    const before = fs.readFileSync(registryFile(), 'utf-8');
    expect(await restore()).toEqual({ success: false, error: chainOpenText(stored().chain), steps: NO_STEPS });
    expect(h.log).toEqual([]);
    expect(fs.readFileSync(registryFile(), 'utf-8')).toBe(before);
  });

  it('and the lane', async () => {
    openChain(OTHER);
    const r = await laneRestore();
    expect(r).toMatchObject({ success: false, error: chainOpenText(stored().chain) });
    expect(h.log).toEqual([]);
  });

  it('the refusal that the ways of the Database screen read does not name it', () => {
    openChain(OTHER);
    expect(fleetBackup.restoreRefusal(containerManager.getBot('a')!)).toBeNull();
  });

  it.each([
    ['is another one', chainOf(OTHER)],
    ['was closed', undefined],
  ])('the second half refuses at its begin when the open chain %s: nothing is fenced and that record stays as it is', async (_name, chain) => {
    const r = await operate(() => patchRegistry('a', { chain }));
    expect(r.success).toBe(false);
    expect(stops()).toEqual([]);
    expect(claimDb.dropSeen).toBe(false);
    expect(dockerLine('ALTER SYSTEM SET')).toBe(-1);
    expect(stored().chain).toEqual(chain && JSON.parse(JSON.stringify(chain)));
  });

  it('a chain that is another one by the save of the second notice: nothing is dropped, and no save writes a step into it', async () => {
    share('b', ['botb-app']);
    h.onCall = (line) => { if (line.includes('pg_dump')) patchRegistry('a', { chain: chainOf(OTHER) }); };
    const r = await operate();
    expect(r.success).toBe(false);
    expect(claimDb.dropSeen).toBe(false);
    expect(readOnlyLifted()).toBe(true);
    expect(starts()).toEqual(['[bot] start b']);
    expect(stored().chain).toEqual(JSON.parse(JSON.stringify(chainOf(OTHER))));
  });
});

describe('M10-18A 8: an order that leaves the app as it is', () => {
  let hooks: string[] = [];
  let startInOp: any;
  beforeEach(() => {
    hooks = [];
    vi.spyOn(appHookClient, 'callAppHook').mockImplementation((async (_inst: unknown, _name: string, _method: string, body: any) => { hooks.push(body.state); return { ok: true, status: 200, body: { saved: true } }; }) as any);
    startInOp = vi.spyOn(containerManager, 'startBotInOp').mockImplementation((async () => { app.a = true; return { success: true }; }) as any);
  });
  const order = (to: 'running' | 'maintenance', opts?: unknown, op = 'restore'): Promise<any> =>
    containerManager.withExternalBotOp('a', op, () => maintenance.runOrderInOp('a', to, 'Back soon', op, opts as any));

  it.each(['restore', 'start'])('Running from Off with leave, under the operation %s: the login is open, nothing starts, and the hook goes out once the app runs', async (op) => {
    expect(await order('running', { app: 'leave' }, op)).toMatchObject({ settled: true, ran: false, runs: false });
    expect(startInOp).not.toHaveBeenCalled();
    expect(hooks).toEqual([]);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, login: 'open', hook: 'unconfirmed' });
    await maintenance.reconcileMaintenance();
    expect(hooks).toEqual([]);
    app.a = true;
    await maintenance.reconcileMaintenance();
    expect(hooks).toEqual(['running']);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, hook: 'confirmed' });
  });

  it('Maintenance from Off with leave: the login is blocked and nothing starts', async () => {
    expect(await order('maintenance', { app: 'leave' })).toMatchObject({ settled: true, ran: false, runs: false });
    expect(startInOp).not.toHaveBeenCalled();
    expect(hooks).toEqual([]);
    expect(stored().maintenance).toMatchObject({ state: 'maintenance', settled: true, login: 'blocked' });
  });

  it.each(['running', 'maintenance'] as const)('%s from Off without it: the order starts the bot and waits for its hook, as today', async (to) => {
    expect(await order(to)).toMatchObject({ settled: true, ran: false, runs: true });
    expect(startInOp).toHaveBeenCalledTimes(1);
    expect(hooks).toEqual([to]);
  });
});

describe('M10-18A 9: orders while the manager stops', () => {
  const given = { settled: true };
  const refusal = { refused: true, error: containerManager.SHUTDOWN_REFUSAL };
  const inOp = (to: 'running' | 'maintenance' | 'off', op = 'restore'): Promise<any> =>
    containerManager.withExternalBotOp('a', op, () => maintenance.runOrderInOp('a', to, 'Back soon', op, { app: 'leave' } as any));
  beforeEach(() => {
    vi.spyOn(containerManager, 'startBotInOp').mockImplementation((async () => { app.a = true; return { success: true }; }) as any);
    vi.spyOn(appHookClient, 'callAppHook').mockResolvedValue({ ok: true, status: 200, body: {} } as any);
  });
  const stopping = () => vi.spyOn(containerManager, 'isShuttingDown').mockReturnValue(true);

  it.each(['running', 'maintenance'] as const)('%s by the operation of the open chain is given', async (to) => {
    openChain();
    stopping();
    expect(await inOp(to)).toMatchObject(given);
    expect(stored().maintenance).toMatchObject({ state: to, settled: true });
  });

  it.each([
    ['Off by the operation of the open chain', () => openChain(), () => inOp('off'), refusal],
    ['Running by an operation with no chain open', () => {}, () => inOp('running'), refusal],
    ['Running by an operation beside a chain of another kind', () => openChain({ kind: 'changes' }), () => inOp('running'), refusal],
    ['an order of the State screen', () => {}, () => maintenance.orderMaintenance('a', 'running', '', () => {}), { accepted: false, status: 503, error: containerManager.SHUTDOWN_REFUSAL }],
    ['an order of the State screen on a bot with a chain', () => openChain(), () => maintenance.orderMaintenance('a', 'running', '', () => {}), { accepted: false, status: 503, error: containerManager.SHUTDOWN_REFUSAL }],
    ['an order of a switch', () => {}, () => maintenance.runMaintenanceOrder('a', 'running', ''), { settled: false, text: containerManager.SHUTDOWN_REFUSAL }],
    ['an order of a switch on a bot with a chain', () => openChain(), () => maintenance.runMaintenanceOrder('a', 'running', ''), { settled: false, text: containerManager.SHUTDOWN_REFUSAL }],
  ] as Array<[string, () => void, () => Promise<unknown>, unknown]>)('%s is refused, and the record stays as it was', async (_name, setup, go, answer) => {
    setup();
    stopping();
    const before = fs.readFileSync(registryFile(), 'utf-8');
    expect(await go()).toEqual(answer);
    expect(fs.readFileSync(registryFile(), 'utf-8')).toBe(before);
  });

  it('the state check that runs an unsettled order again is refused when the stop comes before its order', async () => {
    patchRegistry('a', { maintenance: { ...stored().maintenance, settled: false, lastError: 'the database did not start' } });
    const before = fs.readFileSync(registryFile(), 'utf-8');
    const asked: boolean[] = [];
    vi.spyOn(containerManager, 'isShuttingDown').mockImplementation(() => { const stop = containerManager.isBotBusy('a') !== null; asked.push(stop); return stop; });
    await maintenance.reconcileMaintenance();
    expect(asked).toContain(true);
    expect(fs.readFileSync(registryFile(), 'utf-8')).toBe(before);
  });
});

describe('M10-18A 10: the set-aside under a chain', () => {
  const aside = (own?: string): Promise<string | null> => containerManager.withExternalBotOp('a', 'restore', () => (prepareNewDatabase as any)('a', FILE, true, 'restore', own));
  beforeEach(() => { damaged = true; });
  const untouched = () => {
    expect(stored().fleetDb.volume).toBe(oldVolume);
    expect(stored().keptSets).toBeUndefined();
    expect(h.log.filter(l => l.startsWith('stop '))).toEqual([]);
  };

  it('its own chain does not refuse its step: the volume is set aside and the new database is up', async () => {
    openChain();
    expect(await aside(ID)).toBeNull();
    expect(stored().keptSets).toMatchObject([{ by: 'restore', db: { volume: oldVolume } }]);
    expect(stored().fleetDb.volume).not.toBe(oldVolume);
    expect(stored().chain).toEqual(chainOf());
  });

  it.each([
    ['another chain', () => openChain({ id: 'chain-other', kind: 'changes' }), () => chainOpenText(stored().chain)],
    ['a lane', () => { openChain(); patchRegistry('a', { lane: { op: 'update', id: 'u1', wasRunning: false, startedAt: '2026-12-20T03:00:00.000Z' } }); }, () => 'Its update did not finish; finish it first; nothing was changed'],
    ['a kept-data record', () => {
      openChain();
      patchRegistry('a', { keptOp: { op: 'delete', set: 's', stamp: 's', startedAt: '2026-12-20T03:00:00.000Z', parts: ['db'], dataDir: '/x', outDir: '/x', inDir: '/x', offMessage: '', sharers: [], step: 'recorded' } });
    }, () => containerManager.keptOpOpenText(stored().keptOp)],
  ])('%s refuses it', async (_name, setup, text) => {
    setup();
    expect(await aside(ID)).toBe(text());
    untouched();
  });

  it('a caller that names no chain is refused by every open one', async () => {
    openChain();
    expect(await aside()).toBe(chainOpenText(stored().chain));
    untouched();
  });
});

describe('M10-18A 11: the offer to an operation that stops the bot and the others itself', () => {
  const offer = (opts?: unknown): Promise<any> => (setAsideOffer as any)('a', FILE, opts);
  const QUESTION = () => `The database cannot start; its log says: ${PANIC}. The restore can go on in a new database. Its volume ${oldVolume} is then set aside unchanged and listed under Kept data; nothing is deleted. `
    + `A new empty database with the same login is made on a new volume, and ${FILE} is restored into it. What the bot saved after that backup was taken will not be in the new database. `
    + 'If a step fails, the volume set aside and the backups stay as they are, and this screen says where it stopped.';
  const WHY = (why: string) => ({ why: `The database ends with this error at every start: ${PANIC}. ${why}` });
  const ownOffer = async () => { openChain(); return offer({ own: ID, willStop: true }); };
  const runningBot = () => { patchRegistry('a', { maintenance: undefined }); app.a = true; h.live.a = ['bota-app']; };
  const NEEDS_OFF = 'Its damaged volume can be set aside and a new database made for the restore, which needs the bot Off: choose Off on its State screen, then restore again; nothing was changed';
  const STILL_RUNS = "The bot's container runs although its State is Off; choose Off again to stop it, then restore again; nothing was changed";
  const rows: Array<[string, () => void, string]> = [
    ['a bot in Running that runs', runningBot, NEEDS_OFF],
    ['a bot in Off whose app runs', () => { app.a = true; }, STILL_RUNS],
    ['another bot of the database that runs', () => share('b', ['botb-app']), KEPT_TEXT.aSharers(['Bot b'])],
  ];
  beforeEach(() => { damaged = true; });

  it.each(rows)('%s: the question', async (_name, setup) => {
    setup();
    expect(await ownOffer()).toEqual({ question: QUESTION() });
  });

  it.each(rows)('%s, without willStop: today\'s reason', async (_name, setup, why) => {
    setup();
    expect(await offer()).toEqual(WHY(why));
  });

  it.each(rows)('%s: the set-aside itself still refuses', async (_name, setup, why) => {
    setup();
    expect(await containerManager.withExternalBotOp('a', 'restore', () => (prepareNewDatabase as any)('a', FILE, true, 'restore', ID))).toBe(why);
    expect(stored().fleetDb.volume).toBe(oldVolume);
  });

  it('docker that is silent on another bot still refuses', async () => {
    share('b', []);
    h.live.b = null;
    expect(await ownOffer()).toEqual(WHY(KEPT_TEXT.aSharersUnknown(['Bot b'])));
  });

  it('a chain that is not its own still refuses', async () => {
    runningBot();
    openChain({ id: 'chain-other', kind: 'changes' });
    expect(await offer({ own: ID, willStop: true })).toEqual(WHY(chainOpenText(stored().chain)));
  });
});
