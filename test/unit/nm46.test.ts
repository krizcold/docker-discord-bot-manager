// NM46: an old main that is rebuilt as a copy ends joined to the new main, with the mode key at postgres and the list
// written, and no state between the two lets a lane start its bot on files or mint a database. The real registry, env
// store, join admission, rejoin, watcher, switch and maintenance run here; docker, psql and the bot's hook are faked.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm46-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, app: false as boolean | null, starts: [] as string[], peerLines: [] as string[], upFail: '', execs: [] as string[], sync: [] as string[][],
    /** Runs before each file write of a store; a throw is the write's failure. */
    onWrite: null as ((file: string, data: string) => void) | null,
    /** Runs after each docker client call with its join-fake event name. */
    onEvent: null as ((event: string) => void) | null,
    /** Answers a store file's state in place of the disk; null leaves it to the disk. */
    onState: null as ((file: string) => import('../../src/config/storeFile').StoreFileState | null) | null,
    snapshots: [] as Array<{ reg: string; env: string }>,
    modeFail: '',
    /** The one volume docker says exists. */
    leftVolume: '',
    /** Runs while the switch check reads the new main, before its answer. */
    onPeer: null as (() => Promise<void>) | null,
    /** The real start lane runs; only docker's compose up and the check after it are faked. */
    copyMute: false, realStart: false, ups: [] as Array<{ compose: string; dotenv: string }>,
  };
});

vi.mock('../../src/config/storeFile', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/config/storeFile')>();
  const nodeFs = await import('fs');
  const nodePath = await import('path');
  return {
    ...real,
    storeFileState: (file: string) => h.onState?.(file) ?? real.storeFileState(file),
    writeFileAtomic: (file: string, data: string, mode?: number) => {
      h.onWrite?.(file, data);
      real.writeFileAtomic(file, data, mode);
      const read = (p: string) => { try { return nodeFs.readFileSync(p, 'utf-8'); } catch { return ''; } };
      if (file.endsWith('instances.json') || file.endsWith('storage.json')) {
        h.snapshots.push({ reg: read(nodePath.join(h.dir, 'instances.json')), env: read(file.endsWith('storage.json') ? file : envFileOf()) });
      }
    },
  };
  function envFileOf() { return nodePath.join(h.dir, 'bots', 'a', 'env', 'storage.json'); }
});
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const jf = await import('./join-fake');
  const base = jf.childProcessMock(real) as any;
  const execFile = (cmd: string, args: string[], optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as ((err: Error | null, stdout: string, stderr: string) => void) | undefined;
    const text = args.join(' ');
    if (cmd === 'docker' && text.includes('pg_control_system()') && !text.includes('pg_stat_wal_receiver')) { setTimeout(() => cb?.(null, '7001|1\n', ''), 1); return {}; }
    if (h.copyMute && text.includes('SELECT pg_is_in_recovery();')) { setTimeout(() => cb?.(new Error('mute'), '', 'psql: error: no answer'), 1); return {}; }
    const before = jf.docker.events.length;
    const r = base.execFile(cmd, args, optsOrCb, maybeCb);
    for (const e of jf.docker.events.slice(before)) h.onEvent?.(e);
    return r;
  };
  const spawn = (cmd: string, args: string[], opts?: any) => {
    if (args.some(a => a.includes('-fleet-switch-probe'))) {
      const { EventEmitter } = require('events') as typeof import('events');
      const { PassThrough } = require('stream') as typeof import('stream');
      const c: any = new EventEmitter();
      c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.stdin = new PassThrough(); c.kill = () => true;
      setTimeout(async () => { await h.onPeer?.(); c.stdout.end(`${h.peerLines.join('\n')}\n`); c.stderr.end(''); setTimeout(() => c.emit('close', 0), 2); }, 2);
      return c;
    }
    const before = jf.docker.events.length;
    const c = base.spawn(cmd, args, opts);
    c.on('close', () => { for (const e of jf.docker.events.slice(before)) h.onEvent?.(e); });
    return c;
  };
  const exec = (cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    h.execs.push(cmd);
    if (h.upFail && cmd.includes('up -d fleet-postgres-replica')) return done(new Error(h.upFail));
    if (cmd.includes('up -d fleet-postgres-replica')) h.onEvent?.('copy-up');
    if (cmd.startsWith('docker ps -q')) return done(null, { stdout: h.app ? 'appid\n' : '', stderr: '' });
    done(null, { stdout: '', stderr: '' });
  };
  const execFileSync = (cmd: string, args: string[]) => {
    h.sync.push(args);
    if (cmd !== 'docker') return '';
    if (args[0] === 'volume' && args[1] === 'inspect' && args[2] === h.leftVolume) return '[]';
    if (args[0] === 'volume' && args[1] === 'inspect') throw Object.assign(new Error('x'), { stderr: 'Error: No such volume' });
    return '';
  };
  const mock = { ...base, execFile, spawn, exec, execFileSync };
  return { ...mock, default: mock };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const nodeFs = await import('fs');
  const nodePath = await import('path');
  return {
    ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
    // NM72: the database services' own up comes first; the app's up, with --remove-orphans, is the deploy.
    composeUp: async (file: string, _p?: string, _o?: unknown, opts: { services?: string[]; flags?: string[] } = {}) => {
      if (opts.services && !opts.flags?.includes('--remove-orphans')) return;
      let dotenv = '';
      try { dotenv = nodeFs.readFileSync(nodePath.join(nodePath.dirname(file), '.env'), 'utf-8'); } catch { /* none */ }
      h.ups.push({ compose: nodeFs.readFileSync(file, 'utf-8'), dotenv });
      h.app = true;
    },
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
  };
});
vi.mock('../../src/instance/fleetBackup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/fleetBackup')>()),
  dumpCopyForRebuild: async () => ({ success: true, file: 'copy-pre-rebuild-x.dump' }),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/instance/appHookClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async (_i: unknown, action: string) => (action === 'maintenance' ? { ok: true, body: { restarting: true } } : { ok: false, error: 'no hook' }),
}));
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return {
    ...real,
    // The real lane's refusals, then the start docker answers.
    startBotInOp: async (id: string, op: string) => {
      if (h.realStart) return real.startBotInOp(id, op);
      const refused = real.startPreflightRefusal(id);
      if (refused) return refused;
      h.starts.push(op);
      h.app = true;
      return { success: true };
    },
    updateBot: (id: string, u: any) => {
      if (h.modeFail) throw new Error(h.modeFail);
      return real.updateBot(id, u);
    },
  };
});

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as fleetReplica from '../../src/instance/fleetReplica';
import { certSource, COPY_WAIT, joinFleet, readCopyFactsWhenUp, startOwedCopy, writeEnvList } from '../../src/instance/fleetJoin';
import { joinView, runFleetCopyTick } from '../../src/instance/fleetCopyWatch';
import { rejoinComposed, resetSwitchState, switchTick, switchView, takeOverMain } from '../../src/instance/fleetSwitch';
import { MAINTENANCE_TIMING, readKind, resetMaintenanceState, runMaintenanceOrder } from '../../src/instance/maintenance';
import { runMigration } from '../../src/instance/migrate';
import { admitNewStart, putBack } from '../../src/instance/keptData';
import { joinOwed, joinOwedText, startsFromOff, switchStateRefusal } from '../../src/instance/switchSql';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { COPY_FP, COPY_PEM, docker, fakeJoin, fakeJoinCode, fakeJoinRecord, FIXTURE_FP, FIXTURE_PEM, fixtureCert, resetDocker } from './join-fake';
import { TEST_WAIT_MS } from './wait';

const REGISTRY = path.join(h.dir, 'instances.json');
const STORE = path.join(h.dir, 'bots', 'a', 'env', 'storage.json');
const COMPOSE = path.join(h.dir, 'bots', 'a', 'docker-compose.yml');
const ID = 'a';
const SMDB = 'https://example.invalid/fake/super-modular-discord-bot';
const OLD_URL = 'postgresql://smdb:old-db-pw@a-fleet-postgres:5432/smdb';
const MARK = '2026-12-01T02:00:00.000Z';
const LIST = /^postgresql:\/\/smdb:[^@]+@a-fleet-postgres-replica:5432\/smdb\?[^,]*,postgresql:\/\/smdb:[^@]+@main\.invalid:15432\/smdb\?/;
const HANDOVER = { mode: 'stream', phase: 'stopped', at: '2026-12-01T02:00:00.000Z', slot: 'fleet_standby_x', machine: 'yundera', host: 'main.invalid', port: 15432, cert: FIXTURE_PEM, generation: 2 };
const main = (over: Record<string, unknown> = {}, db: Record<string, unknown> = {}) => ({
  id: ID, sanitizedName: 'a', displayName: 'Contabo', titleName: 'Contabo', status: 'stopped', containerIds: [], sourceType: 'git', sourceId: null, sourceUrl: SMDB,
  envVars: { DATA_BACKEND: 'postgres', OTHER: 'kept' }, createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z', lastBuiltCommit: null,
  fleetBackup: { enabled: false, hour: 4 }, fleetLogin: { password: 'Own-Machine-Secret-01' }, laneStoppedAt: MARK,
  maintenance: { state: 'maintenance', message: '', orderedAt: '2026-12-01T01:00:00.000Z', settled: true, hook: 'confirmed', login: 'blocked', savedByBot: 'maintenance' },
  fleetDb: {
    containerName: 'a-fleet-postgres', user: 'smdb', db: 'smdb', volume: 'a-fleet-postgres-data', password: 'old-db-pw',
    replication: { role: 'smdb_join', password: 'x', hostPort: 15433, publicHost: 'old.invalid', certHost: 'old.invalid' }, handover: HANDOVER, ...db,
  },
  ...over,
});

const bot = () => containerManager.getBot(ID)!;
const rawReg = () => JSON.parse(fs.readFileSync(REGISTRY, 'utf-8')).instances[ID];
const env = () => envManager.getEnvVars(ID);
function writeState(inst: Record<string, unknown>, vars: Record<string, string>): void {
  fs.mkdirSync(path.dirname(STORE), { recursive: true });
  fs.rmSync(STORE, { force: true });
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { [ID]: inst } }, null, 2));
  envManager.setEnvVars(ID, vars);
  h.snapshots.length = 0;
}
const compose = () => fs.writeFileSync(COMPOSE, YAML.stringify({
  name: 'a',
  services: {
    bot: { image: 'bot:latest', container_name: 'a-bot', environment: { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: OLD_URL }, labels: { 'bot-id': ID } },
    'fleet-postgres': { image: 'postgres:16-alpine', container_name: 'a-fleet-postgres', volumes: ['a-fleet-postgres-data:/var/lib/postgresql/data'] },
  },
  volumes: { 'a-fleet-postgres-data': { name: 'a-fleet-postgres-data' } },
}));

async function settled(): Promise<void> {
  for (let i = 0; i < 800; i++) {
    const seed = containerManager.getBot(ID)?.fleetDbReplicaSeed;
    if ((!seed || seed.parked) && containerManager.isBotBusy(ID) === null) return;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error(`the rejoin did not settle: ${JSON.stringify(bot().fleetDbReplicaSeed)}`);
}
const pasted = () => fleetReplica.reseedStalePrimary(bot(), fakeJoinCode(), 'old.invalid', 15433, true);
const note = async () => (await fleetReplica.getFleetReplicaStatus(bot())).seedNote ?? '';

/** The end R1 asks for: the join saved and not pending, both stores at postgres, the list written, nothing minted. */
function expectJoined(): void {
  const inst = bot();
  expect(inst.fleetDb).toBeUndefined();
  expect(inst.fleetDbReplica).toMatchObject({ containerName: 'a-fleet-postgres-replica' });
  expect(inst.fleetJoin).toMatchObject({ host: 'main.invalid', port: 15432, systemId: '7001' });
  expect(inst.fleetJoin?.pending).toBeUndefined();
  expect(inst.envVars?.DATA_BACKEND).toBe('postgres');
  expect(env().DATA_BACKEND).toBe('postgres');
  expect(env().DATA_BACKEND_URL).toMatch(LIST);
  expect(env().OTHER).toBe('kept');
  expect(readKind(inst)).toEqual({ kind: 'copy' });
  expect(containerManager.startPreflightRefusal(ID)).toBeNull();
  expect(containerManager.buildPreflightRefusal(ID)).toBeNull();
  expect(containerManager.updatePreflightRefusal(ID)).toBeNull();
}

/** Every lane that could run the bot or rebuild its deployment refuses, and none of them mints a database. */
async function expectHeld(text: RegExp): Promise<void> {
  const before = { reg: JSON.stringify(rawReg()), env: JSON.stringify(env()) };
  h.starts.length = 0;
  const refused = async (p: Promise<{ success: boolean; error?: string }>) => {
    const r = await p;
    expect(r.success).toBe(false);
    expect(r.error).toMatch(text);
  };
  await refused(containerManager.startBot(ID));
  await refused(containerManager.restartBot(ID));
  await refused(containerManager.pullAndRebuild(ID));
  await refused(containerManager.buildBot(ID));
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { [ID]: { ...rawReg(), status: 'running', pendingApply: true } } }, null, 2));
  expect(containerManager.startPreflightRefusal(ID)?.error).toMatch(text);
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { [ID]: JSON.parse(before.reg) } }, null, 2));
  const order = await runMaintenanceOrder(ID, 'running', '');
  expect(order).toMatchObject({ settled: false, text: expect.stringMatching(text) });
  expect(await admitNewStart(ID)).toMatchObject({ ok: false });
  expect(containerManager.ensureFleetDataBackend(bot())).toBeNull();
  expect(h.starts).toEqual([]);
  expect(JSON.stringify(env())).toBe(before.env);
  expect(rawReg().fleetDb).toEqual(JSON.parse(before.reg).fleetDb);
}
const PENDING = /^This machine's own database was replaced by the one on .* \(main\.invalid:15432\), and the bot's database list is not written yet/;
const REPLICA = {
  containerName: 'a-fleet-postgres-replica', volume: 'a-fleet-postgres-replica-data', slot: 'fleet_standby_a', primaryHost: 'main.invalid', primaryPort: 15432,
  publicHost: 'old.invalid', hostPort: 15433, certHost: 'old.invalid', user: 'smdb', db: 'smdb', seededAt: 1_700_000_000_000, seededBy: 1,
};
/** A copy with no join code, so the list is owed. */
const broken = (over: Record<string, unknown> = {}) => writeState(main({
  fleetDb: undefined, laneStoppedAt: undefined, envVars: { OTHER: 'kept' }, fleetDbReplica: REPLICA,
  maintenance: { state: 'running', message: '', orderedAt: 'x', settled: true, hook: 'none', login: 'not-managed', savedByBot: 'maintenance' }, ...over,
}), { OTHER: 'kept' });
/** A pending join on a machine that holds no copy. */
const owed = (over: Record<string, unknown> = {}) => writeState(main({
  fleetDb: undefined, laneStoppedAt: undefined, fleetJoin: fakeJoinRecord({ pending: { since: MARK }, ...over }),
}), { DATA_BACKEND: 'postgres', OTHER: 'kept' });
const UNREACHED = (reason: string) => `Can't reach the main at main.invalid:15432 (${reason}); nothing was changed. The main's machine must accept connections on that port. A machine that cannot open a port can be the main only when it runs alone.`;

beforeEach(() => {
  resetDocker();
  resetSwitchState();
  resetMaintenanceState();
  releaseFleetBackupBusy(ID);
  certSource.fetch = fixtureCert;
  Object.assign(h, { app: false, upFail: '', onWrite: null, onEvent: null, onState: null, modeFail: '', leftVolume: '', onPeer: null, copyMute: false, realStart: false, peerLines: ['7001|2|0/5000000|', 'false', '0', '16384|', '2|yundera|2026-12-01T02:05:00Z'] });
  for (const list of [h.starts, h.execs, h.sync, h.snapshots, h.ups]) list.length = 0;
  Object.assign(COPY_WAIT, { ms: 30, pauseMs: 5 });
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 20, hookWaitPauseMs: 1, hookWaitTryMs: 10, sessionPauseMs: 0 });
  docker.mint.out = 'exists';
  fs.rmSync(path.join(h.dir, 'bots', ID), { recursive: true, force: true });
  fs.mkdirSync(path.join(h.dir, 'bots', ID, 'data'), { recursive: true });
  compose();
  writeState(main(), { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: OLD_URL, OTHER: 'kept' });
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('R1: each lane that rebuilds an old main ends joined', () => {
  it('Rejoin as a copy with a pasted code', async () => {
    expect(await pasted()).toEqual({ success: true, started: true });
    await settled();
    expect(await note()).toContain('Joined the main at main.invalid:15432. The bot uses the 2 database address(es) from its next start; choose Running on the State screen to start it.');
    expectJoined();
    expect(bot().fleetJoin?.code).toBe(fakeJoinCode());
  });

  it('Rejoin as a copy of the recorded hand-over', async () => {
    expect(await rejoinComposed(ID)).toEqual({ success: true, started: true });
    await settled();
    expectJoined();
  });

  it('the automatic rejoin of a hand-over', async () => {
    await switchTick(Date.now());
    await settled();
    expectJoined();
  });

  it('NM84: the automatic rejoin starts nothing while a volume asks; Rejoin as a copy asks the same and its yes starts it', async () => {
    h.leftVolume = 'a-fleet-postgres-replica-data';
    await switchTick(Date.now());
    expect(containerManager.isBotBusy(ID)).toBeNull();
    expect(bot().fleetDbReplicaSeed).toBeUndefined();
    expect(bot().fleetDb?.volume).toBe('a-fleet-postgres-data');
    const asked = await rejoinComposed(ID);
    expect(asked).toMatchObject({ success: false, needsConfirm: true, confirmVolume: h.leftVolume });
    const text = `Rejoining yundera as a copy did not start, because it needs your confirmation first: ${asked.error}. Press Rejoin as a copy, which asks for it. The manager never confirms it by itself: it looks again in 30 minutes, and starts only when there is nothing left to confirm.`;
    expect(switchView(bot()).lines).toContain(text);
    expect(await rejoinComposed(ID, { confirmVolume: h.leftVolume })).toEqual({ success: true, started: true });
    expect(bot().fleetDb?.handover?.machine).toBe('yundera');
    expect(switchView(bot()).lines).not.toContain(text);
    await settled();
    expectJoined();
  });

  it.each([
    { name: 'Rejoin as a copy of the recorded main', start: () => rejoinComposed(ID, { confirmVolume: h.leftVolume }) },
    { name: 'Rejoin as a copy with a pasted code', start: () => fleetReplica.reseedStalePrimary(bot(), fakeJoinCode(), 'old.invalid', 15433, true, { confirmVolume: h.leftVolume }) },
    { name: 'the automatic retry once the volume is gone', start: () => { h.leftVolume = ''; return switchTick(Date.now() + 31 * 60_000); } },
  ])('NM84: $name drops the line that said why the rejoin did not start, and keeps the rest of the hand-over', async ({ start }) => {
    h.leftVolume = 'a-fleet-postgres-replica-data';
    await switchTick(Date.now());
    const { rejoinError, rejoinTriedAt, ...rest } = rawReg().fleetDb.handover;
    expect(rejoinError).toContain('needs your confirmation first');
    const before = Date.now();
    await start();
    await settled();
    expectJoined();
    const last = h.snapshots.map(s => JSON.parse(s.reg).instances[ID]).filter(i => i.fleetDb).pop();
    expect(last.fleetDb.handover).toEqual({ ...rest, rejoinTriedAt: expect.any(Number) });
    expect(last.fleetDb.handover.rejoinTriedAt).toBeGreaterThanOrEqual(before);
    expect(before).toBeGreaterThanOrEqual(rejoinTriedAt);
  });

  it('NM84: a rejoin whose line cannot be removed still runs, and the log says so', async () => {
    h.leftVolume = 'a-fleet-postgres-replica-data';
    await switchTick(Date.now());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.onWrite = (f, d) => {
      const i = f.endsWith('instances.json') ? JSON.parse(d).instances[ID] : null;
      if (i?.fleetDbReplicaSeed && i.fleetDb && !i.fleetDb.handover.rejoinError) throw new Error('ENOSPC');
    };
    const r = await rejoinComposed(ID, { confirmVolume: h.leftVolume });
    h.onWrite = null;
    const lines = warn.mock.calls.map(c => c[0]);
    warn.mockRestore();
    expect(r).toEqual({ success: true, started: true });
    expect(lines).toContain('[Switch] Contabo: the rebuild as a copy started, but the record that it had not started could not be removed (ENOSPC)');
    await settled();
    expectJoined();
  });

  it("NM85: the operator's yes given while the switch check reads the new main: the check does not write the reason back", async () => {
    h.leftVolume = 'a-fleet-postgres-replica-data';
    await switchTick(Date.now());
    expect(rawReg().fleetDb.handover.rejoinError).toContain('needs your confirmation first');
    h.peerLines = ['7001|2|0/5000000|', 'false', '0', '16384|', '1|yundera|2026-12-01T02:05:00Z'];
    let yes: unknown;
    h.onPeer = async () => { h.onPeer = null; yes = await rejoinComposed(ID, { confirmVolume: h.leftVolume }); };
    h.snapshots.length = 0;
    await switchTick(Date.now() + 31 * 60_000);
    expect(yes).toEqual({ success: true, started: true });
    await settled();
    expectJoined();
    const last = h.snapshots.map(s => JSON.parse(s.reg).instances[ID]).filter(i => i.fleetDb).pop().fleetDb.handover;
    expect(last).toMatchObject({ mode: 'stream', machine: 'yundera' });
    expect(last).not.toHaveProperty('rejoinError');
    expect(last).not.toHaveProperty('lastCheck');
  });

  describe('NM163: a rebuild after a planned move that did not run to its end', () => {
    const MIN = 60_000;
    const mark = () => rawReg().fleetDb.handover;
    const seeds = () => h.snapshots.map(s => JSON.parse(s.reg).instances[ID].fleetDbReplicaSeed?.startedAt).filter((s, i, all) => s && all.indexOf(s) === i).length;
    /** A rebuild the check started, held where its preflight reads docker, so that a Cancel meets it running. */
    const running = async () => {
      let go!: () => void;
      const gate = new Promise<void>(r => { go = r; });
      vi.spyOn(containerManager, 'runningNonSidecarContainers').mockImplementationOnce(async () => { await gate; return []; });
      await switchTick(Date.now());
      expect(containerManager.isBotBusy(ID)).toBe('replica-seed');
      return go;
    };
    const cancel = () => {
      const seed = bot().fleetDbReplicaSeed!;
      return fleetReplica.cancelReplicaSeed(bot(), { startedAt: seed.startedAt, parked: false, committed: false, confirm: true });
    };
    const CANCELLED = /^Handed over to yundera on 2026-12-01 02:00 UTC\. The rebuild of this machine as its copy was cancelled on .* UTC, so the manager starts none by itself\. Press Rejoin as a copy to start it\.$/;
    afterEach(() => { vi.restoreAllMocks(); });

    it('cancelled by the operator: the check starts none again, also after a manager restart, and Rejoin as a copy does', async () => {
      const go = await running();
      expect(await cancel()).toEqual({ success: true });
      go();
      await settled();
      expect(bot().fleetDbReplicaSeed).toBeUndefined();
      expect(bot().fleetDb).toBeDefined();
      expect(mark()).toMatchObject({ rejoinCancelledAt: expect.any(String) });
      expect(switchView(bot()).lines).toEqual([expect.stringMatching(CANCELLED)]);
      for (const m of [6, 31, 24 * 60]) {
        resetSwitchState();
        await switchTick(Date.now() + m * MIN);
        expect(containerManager.isBotBusy(ID)).toBeNull();
      }
      expect(seeds()).toBe(1);
      expect(await rejoinComposed(ID)).toEqual({ success: true, started: true });
      expect(mark().rejoinCancelledAt).toBeUndefined();
      await settled();
      expectJoined();
    });

    it('cancelled, and the manager stopped before the run ended: settled at the start, and none starts again', async () => {
      const go = await running();
      await cancel();
      const cut = fs.readFileSync(REGISTRY, 'utf-8');
      go();
      await settled();
      fs.writeFileSync(REGISTRY, cut);
      await fleetReplica.parkInterruptedReplicaSeeds();
      expect(bot().fleetDbReplicaSeed).toBeUndefined();
      resetSwitchState();
      await switchTick(Date.now() + 24 * 60 * MIN);
      expect(containerManager.isBotBusy(ID)).toBeNull();
      expect(switchView(bot()).lines).toEqual([expect.stringMatching(CANCELLED)]);
    });

    it('a Cancel that cannot be saved is refused and leaves neither mark', async () => {
      const go = await running();
      h.onWrite = f => { if (f.endsWith('instances.json')) throw new Error('ENOSPC'); };
      expect(await cancel()).toEqual({ success: false, error: 'The cancel could not be recorded (ENOSPC), so the seed runs on; nothing was changed' });
      h.onWrite = null;
      expect(mark().rejoinCancelledAt).toBeUndefined();
      expect(rawReg().fleetDbReplicaSeed.cancelRequested).toBeUndefined();
      go();
      await settled();
      expectJoined();
    });

    it('broken off by itself: the reason and the 30 minutes are recorded, shown and logged, and the check tries again then, not before, also after the note is dismissed', async () => {
      const lines: string[] = [];
      vi.spyOn(console, 'warn').mockImplementation(l => { lines.push(String(l)); });
      vi.spyOn(containerManager, 'runningNonSidecarContainers').mockResolvedValueOnce(['a-bot']);
      await switchTick(Date.now());
      await settled();
      const text = 'Rebuilding this machine as a copy of yundera stopped: containers of this instance still run (a-bot); stop them, then re-seed again; nothing was destroyed. The manager tries again in 30 minutes, or press Rejoin as a copy.';
      const at = mark().rejoinTriedAt;
      expect(mark().rejoinError).toBe(text);
      expect(switchView(bot()).lines).toContain(text);
      expect(lines.filter(l => l.startsWith('[Switch]'))).toEqual([`[Switch] Contabo: ${text}`]);
      const seed = bot().fleetDbReplicaSeed!;
      expect(seed.parked).toBe(true);
      expect(await fleetReplica.cancelReplicaSeed(bot(), { startedAt: seed.startedAt, parked: true })).toEqual({ success: true, dismissed: true });
      await switchTick(at + 30 * MIN - 1);
      expect(containerManager.isBotBusy(ID)).toBeNull();
      resetSwitchState();
      await switchTick(at + 30 * MIN);
      expect(containerManager.isBotBusy(ID)).toBe('replica-seed');
      await settled();
      expectJoined();
    });

    it('broken off by a manager restart: the same line, with 30 minutes from the restart', async () => {
      const go = await running();
      const cut = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
      go();
      await settled();
      cut.instances[ID].fleetDb.handover.rejoinTriedAt = 5;
      fs.writeFileSync(REGISTRY, JSON.stringify(cut, null, 2));
      const before = Date.now();
      await fleetReplica.parkInterruptedReplicaSeeds();
      expect(mark().rejoinError).toBe('Rebuilding this machine as a copy of yundera stopped: the manager restarted during the seed (phase preparing). The manager tries again in 30 minutes, or press Rejoin as a copy.');
      expect(mark().rejoinTriedAt).toBeGreaterThanOrEqual(before);
    });

    it('broken off by a manager restart in the middle of the removal: no try is recorded or promised', async () => {
      const lines: string[] = [];
      vi.spyOn(console, 'warn').mockImplementation(l => { lines.push(String(l)); });
      const go = await running();
      const cut = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
      go();
      await settled();
      cut.instances[ID].fleetDb.retiringAt = '2026-12-01T03:00:00.000Z';
      fs.writeFileSync(REGISTRY, JSON.stringify(cut, null, 2));
      await fleetReplica.parkInterruptedReplicaSeeds();
      expect(bot().fleetDbReplicaSeed?.parked).toBe(true);
      expect(mark().rejoinError).toBeUndefined();
      expect(lines.join(' ')).not.toContain('tries again in 30 minutes');
      expect(switchView(bot()).lines).toEqual(['Handed over to yundera on 2026-12-01 02:00 UTC. A removal of this database began on 2026-12-01 03:00 UTC and has not finished; until it ends, the manager starts no rebuild of this machine as a copy by itself.']);
    });

    it('broken off while the reason cannot be saved: the check still waits 30 minutes from the start', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.spyOn(containerManager, 'runningNonSidecarContainers').mockResolvedValueOnce(['a-bot']);
      const before = Date.now();
      h.onWrite = (f, d) => { if (f.endsWith('instances.json') && JSON.parse(d).instances[ID].fleetDb?.handover?.rejoinError) throw new Error('ENOSPC'); };
      await switchTick(Date.now());
      await settled();
      h.onWrite = null;
      expect(mark().rejoinError).toBeUndefined();
      expect(mark().rejoinTriedAt).toBeGreaterThanOrEqual(before);
      resetSwitchState();
      await switchTick(before + 29 * MIN);
      expect(containerManager.isBotBusy(ID)).toBeNull();
    });

    describe('a rebuild onto another main than the one handed over to, from its pasted code', () => {
      const C = { host: 'third.invalid', port: 15440, machine: 'third', fp: COPY_FP };
      beforeEach(() => { certSource.fetch = async host => (host === C.host ? { ok: true, pem: COPY_PEM, fp: COPY_FP } : fixtureCert()); });
      const ontoC = () => fleetReplica.reseedStalePrimary(bot(), fakeJoinCode(C), 'old.invalid', 15433, true);
      const held = async () => {
        let go!: () => void;
        const gate = new Promise<void>(r => { go = r; });
        vi.spyOn(containerManager, 'runningNonSidecarContainers').mockImplementationOnce(async () => { await gate; return []; });
        expect(await ontoC()).toEqual({ success: true, started: true });
        expect(bot().fleetDbReplicaSeed).toMatchObject({ primaryHost: C.host, primaryPort: C.port });
        return go;
      };

      it('broken off by itself: the hand-over is untouched, and neither the screen nor the log promises a try', async () => {
        const lines: string[] = [];
        vi.spyOn(console, 'warn').mockImplementation(l => { lines.push(String(l)); });
        vi.spyOn(containerManager, 'runningNonSidecarContainers').mockResolvedValueOnce(['a-bot']);
        const shown = switchView(bot()).lines;
        expect(await ontoC()).toEqual({ success: true, started: true });
        await settled();
        expect(bot().fleetDbReplicaSeed).toMatchObject({ parked: true, primaryHost: C.host, lastError: expect.stringContaining('still run (a-bot)') });
        expect(mark()).toEqual(HANDOVER);
        expect(switchView(bot()).lines).toEqual(shown);
        expect(lines.filter(l => l.startsWith('[Switch]'))).toEqual([]);
      });

      it('broken off by a manager restart: the hand-over is untouched', async () => {
        const go = await held();
        const cut = fs.readFileSync(REGISTRY, 'utf-8');
        expect(await cancel()).toEqual({ success: true });
        go();
        await settled();
        fs.writeFileSync(REGISTRY, cut);
        await fleetReplica.parkInterruptedReplicaSeeds();
        expect(bot().fleetDbReplicaSeed).toMatchObject({ parked: true, primaryHost: C.host });
        expect(mark()).toEqual(HANDOVER);
      });

      it('cancelled: the rebuild onto the target of the hand-over is not cancelled, and the check starts it once that is the main', async () => {
        const go = await held();
        expect(await cancel()).toEqual({ success: true });
        go();
        await settled();
        expect(bot().fleetDbReplicaSeed).toBeUndefined();
        expect(mark()).toEqual(HANDOVER);
        await switchTick(Date.now());
        await settled();
        expectJoined();
      });

      it('a code of the same machine under another address, known by its certificate: its Cancel stands for the check too', async () => {
        let go!: () => void;
        const gate = new Promise<void>(r => { go = r; });
        vi.spyOn(containerManager, 'runningNonSidecarContainers').mockImplementationOnce(async () => { await gate; return []; });
        expect(await fleetReplica.reseedStalePrimary(bot(), fakeJoinCode({ host: '192.0.2.7', port: 15432, machine: 'yundera' }), 'old.invalid', 15433, true)).toEqual({ success: true, started: true });
        expect(bot().fleetDbReplicaSeed).toMatchObject({ primaryHost: '192.0.2.7', primaryFp: FIXTURE_FP });
        expect(mark()).toMatchObject({ rejoinTriedAt: expect.any(Number) });
        expect(await cancel()).toEqual({ success: true });
        go();
        await settled();
        expect(mark()).toMatchObject({ rejoinCancelledAt: expect.any(String) });
        await switchTick(Date.now() + 24 * 60 * MIN);
        expect(containerManager.isBotBusy(ID)).toBeNull();
      });

      it('started after a Cancel of the rebuild onto the target: that Cancel stands', async () => {
        const stopped = { ...HANDOVER, rejoinCancelledAt: '2026-12-01T03:00:00.000Z' };
        writeState(main({}, { handover: stopped }), { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: OLD_URL, OTHER: 'kept' });
        const go = await held();
        expect(await cancel()).toEqual({ success: true });
        go();
        await settled();
        expect(mark()).toEqual(stopped);
        await switchTick(Date.now() + 24 * 60 * MIN);
        expect(containerManager.isBotBusy(ID)).toBeNull();
      });
    });
  });

  describe('NM163: a re-seed beside another open operation, as the hook after a push asks for it', () => {
    const asTheHook = () => fleetReplica.reseedStalePrimary(bot(), fakeJoinCode(), 'old.invalid', 15433, false, { dumpDone: true, safetyDump: 'pre-push-x.dump' });
    const put = (over: Record<string, unknown>, others: Record<string, unknown> = {}) => fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { [ID]: { ...rawReg(), ...over }, ...others } }, null, 2));
    const rec = { to: 'file', phase: 'waiting', jobIds: [] };
    const cases: Array<[string, () => void, RegExp]> = [
      ["this bot's migration", () => put({ migrate: rec }), /^A data migration to JSON files is open on this bot, so its database setup cannot change until it ends; nothing was changed$/],
      ["another bot's migration of its database", () => put({}, { b: { ...rawReg(), id: 'b', displayName: 'B', fleetDb: undefined, migrate: { ...rec, sharers: [ID] } } }), /^B's data migration to JSON files is open on the database this bot uses/],
      ['an unfinished Put back', () => put({ keptOp: { op: 'put-back', set: 's', stamp: 's', startedAt: 'x', parts: ['folder'], dataDir: 'd', outDir: 'o', inDir: 'i', offMessage: '', sharers: [], step: 'recorded' } }), /did not finish on this bot, so a change of its database setup is refused until it does/],
    ];
    afterEach(() => { vi.restoreAllMocks(); });
    it.each(cases)('%s: refused before the main is read, no seed', async (_n, open, text) => {
      open();
      certSource.fetch = async () => { throw new Error('the main was read'); };
      expect(await asTheHook()).toEqual({ success: false, error: expect.stringMatching(text) });
      expect(bot().fleetDbReplicaSeed).toBeUndefined();
    });
    it.each(cases)('%s that began while the main was read: refused, no seed', async (_n, open, text) => {
      certSource.fetch = async (...a: Parameters<typeof fixtureCert>) => { open(); return fixtureCert(...a); };
      expect(await asTheHook()).toEqual({ success: false, error: expect.stringMatching(text) });
      expect(bot().fleetDbReplicaSeed).toBeUndefined();
      expect(containerManager.isBotBusy(ID)).toBeNull();
    });
    it.each([
      ['a removal of this database', () => put({ fleetDb: { ...rawReg().fleetDb, retiringAt: '2026-12-01T03:00:00Z' } })],
      ['a Cancel', () => put({ fleetDb: { ...rawReg().fleetDb, handover: { ...rawReg().fleetDb.handover, rejoinCancelledAt: '2026-12-01T03:00:00Z' } } })],
    ])("%s that began while the check's own rebuild read the main: not started, and no try is promised", async (_n, begin) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      let read = false;
      h.onPeer = async () => { read = true; };
      certSource.fetch = async (...a: Parameters<typeof fixtureCert>) => { if (read) begin(); return fixtureCert(...a); };
      await switchTick(Date.now());
      expect(containerManager.isBotBusy(ID)).toBeNull();
      expect(bot().fleetDbReplicaSeed).toBeUndefined();
      expect(rawReg().fleetDb.handover.rejoinError).toBeUndefined();
    });
  });

  it('NM84 and NM85: after a push the automatic try meets a question; the yes to Rejoin as a copy starts the rebuild, and the record owes nothing more', async () => {
    const at = Date.now();
    writeState(main({}, { handover: { mode: 'push', phase: 'done', machine: 'yundera', host: 'main.invalid', port: 15432, code: fakeJoinCode(), pushId: 'b1', generation: 2, at: 'x', rejoinOwed: true, rejoinTriedAt: at } }), { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: OLD_URL, OTHER: 'kept' });
    h.peerLines = ['7001|2|0/5000000|', 'false', '0', '16384|b1', '2|yundera|2026-12-01T02:05:00Z'];
    h.leftVolume = 'a-fleet-postgres-replica-data';
    await switchTick(at + 30 * 60_000);
    expect(containerManager.isBotBusy(ID)).toBeNull();
    expect(bot().fleetDbReplicaSeed).toBeUndefined();
    expect(docker.events).not.toContain('wipe');
    expect(rawReg().fleetDb.handover).toMatchObject({ rejoinOwed: true, rejoinTriedAt: at + 30 * 60_000 });
    const asked = await rejoinComposed(ID);
    expect(asked).toMatchObject({ success: false, needsConfirm: true, confirmVolume: h.leftVolume });
    expect(switchView(bot()).lines).toEqual(["A move is recorded: a push to yundera. If yundera is lost for good, press Cancel the move, which makes this machine the main again.", `Rejoining yundera as a copy did not start, because it needs your confirmation first: ${asked.error}. Press Rejoin as a copy, which asks for it. The manager never confirms it by itself: it looks again in 30 minutes, and starts only when there is nothing left to confirm.`]);
    h.snapshots.length = 0;
    expect(await rejoinComposed(ID, { confirmVolume: asked.confirmVolume })).toEqual({ success: true, started: true });
    expect(switchView(bot()).lines).toEqual(["A move is recorded: a push to yundera. If yundera is lost for good, press Cancel the move, which makes this machine the main again."]);
    await settled();
    expectJoined();
    expect(bot().fleetDbReplica?.volume).toBe(asked.confirmVolume);
    expect(docker.events).toContain('wipe');
    const last = h.snapshots.map(s => JSON.parse(s.reg).instances[ID]).filter(i => i.fleetDb).pop().fleetDb.handover;
    expect(last).toMatchObject({ mode: 'push', phase: 'done', pushId: 'b1' });
    expect(last).not.toHaveProperty('rejoinError');
    expect(last).not.toHaveProperty('rejoinOwed');
  });

  it('the rejoin of a push', async () => {
    const code = fakeJoinCode();
    writeState(main({}, { handover: { mode: 'push', phase: 'done', machine: 'yundera', host: 'main.invalid', port: 15432, code, pushId: 'b1', generation: 2, at: 'x' } }), { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: OLD_URL, OTHER: 'kept' });
    h.peerLines = ['7001|2|0/5000000|', 'false', '0', '16384|b1', '2|yundera|2026-12-01T02:05:00Z'];
    expect(await rejoinComposed(ID)).toEqual({ success: true, started: true });
    await settled();
    expectJoined();
  });

  it('a main whose mode key is only in the env store, as a take-over leaves it', async () => {
    writeState(main({ envVars: { OTHER: 'kept' } }), { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: OLD_URL, OTHER: 'kept' });
    await pasted();
    await settled();
    expectJoined();
  });

  it('a copy that answers only after its container started', async () => {
    docker.copy = null;
    COPY_WAIT.ms = TEST_WAIT_MS;
    let up = false;
    h.onEvent = e => { if (e === 'copy-up') up = true; else if (e === 'copy-facts' && up) docker.copy = 'true|streaming|7001|1|0/4000000'; };
    await pasted();
    await settled();
    expectJoined();
  });

  it('a join code with line breaks in it is saved as one line', async () => {
    const c = fakeJoinCode();
    await fleetReplica.reseedStalePrimary(bot(), `${c.slice(0, 30)}\n ${c.slice(30)}`, 'old.invalid', 15433, true);
    await settled();
    expectJoined();
    expect(bot().fleetJoin?.code).toBe(c);
  });
});

describe('R1: a manager restart at each write between the retire and the join', () => {
  it('each state holds every lane, reads as a database bot and ends joined by the retry', async () => {
    await pasted();
    await settled();
    expectJoined();
    const states = h.snapshots.map(s => ({ ...s })).filter((s, i, all) => i === 0 || s.reg !== all[i - 1].reg || s.env !== all[i - 1].env);
    const after = states.filter(s => !JSON.parse(s.reg).instances[ID].fleetDb);
    const retiring = states.filter(s => JSON.parse(s.reg).instances[ID].fleetDb?.retiringAt);
    expect(retiring.length).toBeGreaterThan(0);
    const pending = after.filter(s => JSON.parse(s.reg).instances[ID].fleetJoin?.pending);
    expect(pending.length).toBeGreaterThanOrEqual(6);
    expect(after.slice(0, pending.length)).toEqual(pending);
    for (const s of retiring) {
      fs.writeFileSync(REGISTRY, s.reg);
      fs.writeFileSync(STORE, s.env);
      expect(containerManager.startPreflightRefusal(ID)?.error).toContain('was being removed');
      expect((await containerManager.startBot(ID)).success).toBe(false);
    }
    h.onWrite = null;
    for (const s of pending) {
      fs.writeFileSync(REGISTRY, s.reg);
      fs.writeFileSync(STORE, s.env);
      const kind = readKind(bot());
      expect(['copy', 'external']).toContain((kind as { kind: string }).kind);
      await expectHeld(PENDING);
      await fleetReplica.parkInterruptedReplicaSeeds();
      await expectHeld(PENDING);
      await runFleetCopyTick();
      expect(bot().fleetJoin?.pending).toBeUndefined();
      expect(env().DATA_BACKEND).toBe('postgres');
      expect(env().DATA_BACKEND_URL).toContain('@main.invalid:15432/smdb');
      expect(env().DATA_BACKEND_URL).not.toContain('a-fleet-postgres:5432');
      expect(containerManager.startPreflightRefusal(ID)).toBeNull();
      expect(bot().fleetDb).toBeUndefined();
    }
    const done = after[after.length - 1];
    expect(JSON.parse(done.reg).instances[ID].fleetJoin.pending).toBeUndefined();
  }, 60_000);

  it('the join record lands in the save that drops the database record, its code encrypted', async () => {
    await pasted();
    await settled();
    const first = h.snapshots.map(s => JSON.parse(s.reg).instances[ID]).find(i => !i.fleetDb)!;
    expect(first.fleetJoin).toMatchObject({ host: 'main.invalid', port: 15432, db: 'smdb', fp: FIXTURE_FP, machine: 'main.invalid', pending: { since: expect.any(String) } });
    expect(first.fleetJoin.code).toMatch(/^v2:/);
    for (const s of h.snapshots) expect(s.reg).not.toContain(fakeJoinCode());
    const answer = containerManager.withoutRecordSecrets(bot())!;
    expect(answer.fleetJoin?.code).toBe('');
  });

  it('a build in the half state, with the mode key at postgres and no URL, mints no database', async () => {
    let seen: unknown = 'not read';
    h.onEvent = e => {
      if (e !== 'wipe') return;
      h.onEvent = null;
      seen = [env().DATA_BACKEND, env().DATA_BACKEND_URL, containerManager.ensureFleetDataBackend(bot()), bot().fleetDb];
    };
    await pasted();
    await settled();
    expect(seen).toEqual(['postgres', undefined, null, undefined]);
  });

  it('a seed that fails leaves no copy, and the retry joins this machine without one', async () => {
    docker.basebackupFail = 'pg_basebackup: error: cut';
    await pasted();
    await settled();
    expect(bot().fleetDbReplica).toBeUndefined();
    expect(bot().fleetDbReplicaSeed).toMatchObject({ parked: true, committed: true });
    await expectHeld(PENDING);
    await runFleetCopyTick();
    expect(bot().fleetJoin).toMatchObject({ host: 'main.invalid' });
    expect(bot().fleetJoin?.pending).toBeUndefined();
    expect(env().DATA_BACKEND_URL).toMatch(/^postgresql:\/\/smdb:[^@]+@main\.invalid:15432\/smdb\?[^,]*$/);
    expect(containerManager.startPreflightRefusal(ID)).toBeNull();
  });

  it('NM180 a stored URL that names the new main with another login is removed too, so a seed that fails leaves none', async () => {
    envManager.setEnvVars(ID, { DATA_BACKEND_URL: 'postgresql://other:pw@main.invalid:15432/smdb' });
    docker.basebackupFail = 'pg_basebackup: error: cut';
    await pasted();
    await settled();
    expect(bot().fleetDbReplicaSeed).toMatchObject({ parked: true, committed: true });
    expect(env().DATA_BACKEND_URL).toBeUndefined();
    expect(env().DATA_BACKEND).toBe('postgres');
  });

  it('a URL pin that cannot be removed parks the seed, holds the lanes, and Finish retire keeps the mode key and the list', async () => {
    // The env store's first write after the retire is the removal of the URL.
    h.onWrite = f => { if (f.endsWith('storage.json') && !bot().fleetDb) throw new Error('EROFS'); };
    await pasted();
    await settled();
    expect(bot().fleetDbReplicaSeed).toMatchObject({ parked: true, pinsUnretired: ['DATA_BACKEND_URL'] });
    expect(env().DATA_BACKEND_URL).toBe(OLD_URL);
    await expectHeld(PENDING);
    h.onWrite = null;
    await runFleetCopyTick();
    const list = env().DATA_BACKEND_URL;
    expect(list).toContain('@main.invalid:15432/');
    expect(await fleetReplica.finishPinsRetire(bot())).toMatchObject({ success: true });
    expect(env().DATA_BACKEND_URL).toBe(list);
    expect(env().DATA_BACKEND).toBe('postgres');
  });

  it('Finish retire before any retry removes the old URL, and the lanes stay held', async () => {
    h.onWrite = f => { if (f.endsWith('storage.json') && !bot().fleetDb) throw new Error('EROFS'); };
    await pasted();
    await settled();
    h.onWrite = null;
    expect(await fleetReplica.finishPinsRetire(bot())).toMatchObject({ success: true });
    expect(env().DATA_BACKEND_URL).toBeUndefined();
    expect(env().DATA_BACKEND).toBe('postgres');
    await expectHeld(PENDING);
  });
});

describe('R2: each failed step of the join', () => {
  const afterSeed = (fn: () => void) => { h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; fn(); } }; };
  const row = (name: string, arrange: () => void, heal: () => void, why: RegExp) => ({ name, arrange, heal, why });
  it.each([
    row('the main does not answer', () => afterSeed(() => { certSource.fetch = async () => ({ ok: false, reason: 'timeout' }); }), () => { certSource.fetch = fixtureCert; }, /Can't reach the main at main\.invalid:15432 \(timeout\)/),
    row('the client image is gone', () => afterSeed(() => { docker.imagePresent = false; docker.pullFail = 'denied'; }), () => { docker.imagePresent = true; }, /could not pull postgres:16-alpine: denied/),
    row('the main refuses the login', () => afterSeed(() => { docker.main.fail = 'psql: error: FATAL:  password authentication failed for user "smdb_copy_a"'; }), () => { docker.main.fail = ''; }, /password authentication failed/),
    row('the main blocked this machine', () => afterSeed(() => { docker.mint.out = 'blocked'; docker.main.fail = 'psql: error: FATAL:  role "smdb_copy_a" is not permitted to log in'; }), () => { docker.mint.out = 'exists'; docker.main.fail = ''; }, /the main blocked it|is not permitted to log in/),
    row('the main follows another', () => afterSeed(() => { docker.main.inRecovery = true; }), () => { docker.main.inRecovery = false; }, /follows another database itself/),
    row('the copy does not answer', () => afterSeed(() => { docker.copy = null; }), () => { docker.copy = 'true|streaming|7001|1|0/4000000'; }, /The copy on this machine did not answer/),
    row('the certificate files cannot be written', () => afterSeed(() => { fs.writeFileSync(path.join(h.dir, 'bots', ID, 'data', 'db-certs'), 'x'); }), () => { fs.rmSync(path.join(h.dir, 'bots', ID, 'data', 'db-certs'), { force: true }); }, /certificate files could not be written/),
    row('the join record cannot be saved', () => { h.onWrite = (f, d) => { if (f.endsWith('instances.json') && d.includes('"systemId"')) throw new Error('ENOSPC'); }; }, () => { h.onWrite = null; }, /The join code could not be saved \(ENOSPC\)/),
    row('the mode key cannot be written', () => { h.modeFail = 'ENOSPC'; writeState(main({ envVars: { OTHER: 'kept' } }), { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: OLD_URL, OTHER: 'kept' }); }, () => { h.modeFail = ''; }, /DATA_BACKEND could not be set to postgres \(ENOSPC\)/),
    row('the list cannot be written', () => { h.onWrite = (f, d) => { if (f.endsWith('storage.json') && d.includes('DATA_BACKEND_URL') && !bot().fleetDb) throw new Error('EROFS'); }; }, () => { h.onWrite = null; }, /the Database URL could not be written \(EROFS\)/),
    row('the end of the join cannot be recorded', () => { h.onWrite = (f, d) => { if (f.endsWith('instances.json') && d.includes('"systemId"') && !d.includes('"pending"')) throw new Error('ENOSPC'); }; }, () => { h.onWrite = null; }, /could not record that the join finished \(ENOSPC\)/),
    row('the env store is corrupt', () => afterSeed(() => { fs.writeFileSync(STORE, '{"vars": {'); }), () => { fs.rmSync(STORE); envManager.setEnvVars(ID, { DATA_BACKEND: 'postgres', OTHER: 'kept' }); }, /The env store for this instance cannot be read/),
  ])('$name: held with the reason, retried by the watcher, and joined once it passes', async ({ arrange, heal, why }) => {
    arrange();
    await pasted();
    await settled();
    expect(bot().fleetDbReplica).toMatchObject({ containerName: 'a-fleet-postgres-replica' });
    expect(bot().fleetJoin?.pending).toBeDefined();
    expect(bot().fleetDb).toBeUndefined();
    expect(await note()).toMatch(/The copy runs, but joining main\.invalid did not finish \(.*\), so the bot's database list is not written and the bot does not start\. The manager tries again every 5 minutes; Join with the current main's join code on the Database screen tries now\.$/);
    expect(await note()).toMatch(why);
    if (!why.source.includes('join finished') && !why.source.includes('could not be saved')) expect(bot().fleetJoin?.pending?.error).toMatch(why);
    if (!why.source.includes('env store')) {
      await expectHeld(PENDING);
      await runFleetCopyTick();
      expect(bot().fleetJoin?.pending).toBeDefined();
    } else {
      expect((await containerManager.startBot(ID)).error).toMatch(PENDING);
    }
    heal();
    await runFleetCopyTick();
    expectJoined();
  });

  it('the rejoin with the note ended keeps the reason on the Database screen and in the refusal', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
    const text = joinOwedText(bot())!;
    expect(text).toMatch(/is not written yet \(Can't reach the main at main\.invalid:15432 \(connection refused\); .*\), so the bot does not start; the manager tries again every 5 minutes, and Join with the current main's join code on the Database screen tries now$/);
    expect(joinView(bot())).toMatchObject({ owed: `${text}.`, host: 'main.invalid' });
  });

  it('the pasted Join works at once, without the env editor', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
    docker.main.fail = '';
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: true });
    expectJoined();
  });

  it('a pasted Join of another database is refused, and the kept code stays for the retry', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
    docker.main.fail = '';
    docker.main.systemId = '9999';
    expect(await joinFleet(bot(), fakeJoinCode({ host: 'other.invalid' }))).toMatchObject({ success: false, error: expect.stringContaining('This join code is for a different database') });
    expect(bot().fleetJoin?.code).toBe(fakeJoinCode());
    expect(bot().fleetJoin?.pending?.error).toContain('connection refused');
    expect(joinOwedText(bot())).not.toContain('Remove the copy first');
    docker.main.systemId = '7001';
    await runFleetCopyTick();
    expectJoined();
  });

  it('Join and the retry put a mode key the operator set to file back to postgres', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
    await containerManager.updateBot(ID, { envVars: { DATA_BACKEND: 'file' } });
    await expectHeld(PENDING);
    docker.main.fail = '';
    await runFleetCopyTick();
    expectJoined();
  });

  it('the retry mints no login and starts no container; Join starts a stopped copy', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.copy = null; } };
    await pasted();
    await settled();
    docker.running = 'false';
    docker.events.length = 0;
    h.execs.length = 0;
    await runFleetCopyTick();
    expect(docker.events).not.toContain('mint');
    expect(h.execs.filter(c => c.includes('up -d'))).toEqual([]);
    expect(bot().fleetJoin?.pending?.error).toContain("Join with the current main's join code starts a copy that is stopped");
    h.onEvent = e => { if (e === 'copy-up') docker.copy = 'true|streaming|7001|1|0/4000000'; };
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: true });
    expect(h.execs.some(c => c.includes('up -d fleet-postgres-replica'))).toBe(true);
    expectJoined();
  });

  it('a retry without the stored login says so and mints none', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
    docker.main.fail = '';
    containerManager.updateInstanceFleetLogin(ID, null);
    docker.events.length = 0;
    await runFleetCopyTick();
    expect(docker.events).not.toContain('mint');
    expect(bot().fleetLogin).toBeUndefined();
    expect(bot().fleetJoin?.pending?.error).toContain("This machine's own login to the main is not stored, and the automatic try makes none; Join with the current main's join code makes one");
  });

  it('a copy whose service did not start is held; Join starts it', async () => {
    h.upFail = 'compose up failed';
    await pasted();
    await settled();
    expect(bot().fleetDbReplicaSeed).toMatchObject({ parked: true, lastError: expect.stringContaining('standby service start failed') });
    await expectHeld(PENDING);
    h.upFail = '';
    docker.running = 'false';
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: true });
    expectJoined();
  });

  it('a Join that cannot start the stopped copy says so', async () => {
    h.upFail = 'compose up failed';
    await pasted();
    await settled();
    docker.running = 'false';
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: false, error: expect.stringMatching(/^The copy on this machine is stopped and did not start \(.*Once docker can start it, press Join with the current main's join code again\.$/) });
    expect(bot().fleetJoin?.pending).toBeDefined();
  });

  it('Remove replica ends the retry and drops the kept code; the bot still does not start, and a pasted Join ends it', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
    docker.main.fail = '';
    const r = await fleetReplica.removeFleetReplica(bot());
    expect(r).toMatchObject({ success: true, warning: expect.stringContaining("The bot does not start until this machine joins a main: paste the current main's join code into Join on the Database screen.") });
    expect(rawReg().fleetJoin.code).toBe('');
    expect(bot().fleetJoin?.pending).toBeDefined();
    await expectHeld(/press Join with the current main's join code on the Database screen/);
    expect(joinOwedText(bot())).not.toContain('5 minutes');
    expect(joinView(bot())).toMatchObject({ codeUnreadable: false });
    await runFleetCopyTick();
    expect(bot().fleetJoin?.pending).toBeDefined();
    expect(fleetReplica.provisionFleetReplica(bot(), undefined)).toMatchObject({ success: false, error: expect.stringContaining('paste the main\'s join code first') });
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: true });
    expect(bot().fleetJoin?.pending).toBeUndefined();
    expect(containerManager.startPreflightRefusal(ID)).toBeNull();
  });

  it('Migrate is refused in the half state', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
    expect(await runMigration(ID, 'file', 'press')).toMatchObject({ accepted: false, error: expect.stringMatching(PENDING) });
  });

  it('Maintenance from Off, which would start the bot, and Start on a new database are refused; Off is not', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
    expect(await runMaintenanceOrder(ID, 'off', '')).toMatchObject({ settled: true });
    expect((await runMaintenanceOrder(ID, 'maintenance', '')).text).toMatch(PENDING);
    expect(await admitNewStart(ID)).toMatchObject({ ok: false, answer: { error: expect.stringMatching(PENDING) } });
    expect(h.starts).toEqual([]);
  });
});

describe('R1: the bot that starts uses the list', () => {
  const PLAIN = (v: string) => v.replace(/\$\$/g, '$');
  const expectDeployed = () => {
    expect(h.ups).toHaveLength(1);
    const { compose: text, dotenv } = h.ups[0];
    const services = YAML.parse(text).services;
    expect(services.bot.environment).toMatchObject({ DATA_BACKEND: 'postgres', OTHER: 'kept' });
    expect(PLAIN(services.bot.environment.DATA_BACKEND_URL)).toBe(env().DATA_BACKEND_URL);
    expect(env().DATA_BACKEND_URL).toMatch(LIST);
    expect(services['fleet-postgres']).toBeUndefined();
    expect(services['fleet-postgres-replica']).toMatchObject({ container_name: 'a-fleet-postgres-replica' });
    const line = (key: string) => dotenv.split('\n').find(l => l.startsWith(`${key}=`)) ?? '';
    expect(line('DATA_BACKEND')).toMatch(/^DATA_BACKEND=["']?postgres["']?$/);
    expect(PLAIN(line('DATA_BACKEND_URL'))).toContain(env().DATA_BACKEND_URL);
    for (const t of [text, dotenv]) {
      expect(t).not.toContain('a-fleet-postgres:5432');
      expect(t).not.toContain('old-db-pw');
    }
  };

  // The old sidecar's password differs from the new main's, so any trace of the old URL shows in what the bot gets.
  it('Start, through the real start lane', async () => {
    h.realStart = true;
    writeState(main({ maintenance: { ...main().maintenance, state: 'running' } }), { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: OLD_URL, OTHER: 'kept' });
    expect(fs.readFileSync(COMPOSE, 'utf-8')).toContain('old-db-pw');
    await pasted();
    await settled();
    expectJoined();
    expect(await containerManager.startBot(ID)).toMatchObject({ success: true });
    expectDeployed();
    expect(rawReg().laneStoppedAt).toBeUndefined();
  });

  it('Running after a hand-over, through the real start lane', async () => {
    h.realStart = true;
    await pasted();
    await settled();
    expectJoined();
    expect((await runMaintenanceOrder(ID, 'running', '')).settled).toBe(true);
    expectDeployed();
    expect(rawReg().laneStoppedAt).toBeUndefined();
  });

  it('a copy repaired by a pasted Join (R4), through the real start lane', async () => {
    h.realStart = true;
    writeState(main({
      fleetDb: undefined, laneStoppedAt: undefined, envVars: { OTHER: 'kept' },
      fleetDbReplica: { containerName: 'a-fleet-postgres-replica', volume: 'a-fleet-postgres-replica-data', slot: 's', primaryHost: 'main.invalid', primaryPort: 15432, publicHost: 'old.invalid', hostPort: 15433, certHost: 'old.invalid', user: 'smdb', db: 'smdb', seededAt: 1, seededBy: 1 },
      maintenance: { ...main().maintenance, state: 'running' },
    }), { OTHER: 'kept' });
    const c = YAML.parse(fs.readFileSync(COMPOSE, 'utf-8'));
    c.services['fleet-postgres-replica'] = { image: 'postgres:16-alpine', container_name: 'a-fleet-postgres-replica' };
    delete c.services['fleet-postgres'];
    c.services.bot.environment = { OTHER: 'kept' };
    fs.writeFileSync(COMPOSE, YAML.stringify(c));
    expect((await containerManager.startBot(ID)).success).toBe(false);
    expect(h.ups).toEqual([]);
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: true });
    expect(await containerManager.startBot(ID)).toMatchObject({ success: true });
    expectDeployed();
  });
});

describe('review 1: what the half state holds and says', () => {
  const pending = async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
  };
  const OFF = { state: 'off', message: '', orderedAt: 'x', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: 'maintenance', held: { state: 'not-running' } };
  const SET = { id: 'set-1', keptAt: '2026-11-01T00:00:00.000Z', by: 'new-start' };
  const OLD_JOIN = () => ({ code: fakeJoinCode({ host: 'm0.invalid' }), host: 'm0.invalid', port: 15432, db: 'smdb', fp: FIXTURE_FP, machine: 'm0', joinedAt: 'x', addresses: [] });
  const KEPT_COPY = { containerName: 'a-fleet-postgres-replica', volume: 'a-fleet-postgres-replica-data-kept', slot: 's', primaryHost: 'm0.invalid', primaryPort: 15432, certHost: 'x', user: 'smdb', db: 'smdb', seededAt: 1, seededBy: 1 };
  const KEPT_DB = { containerName: 'a-fleet-postgres', user: 'smdb', db: 'smdb', volume: 'a-fleet-postgres-data-kept', password: 'kept-pw' };
  const save = (over: Record<string, unknown>) => fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { [ID]: { ...rawReg(), ...over } } }, null, 2));
  const sets = (): Array<[string, Record<string, unknown>]> => [
    ['a copy', { ...SET, folder: null, copy: KEPT_COPY, join: OLD_JOIN() }],
    ['a main', { ...SET, folder: null, db: KEPT_DB }],
    ['a folder', { ...SET, folder: path.join(h.dir, 'bots', ID, 'data.kept-x') }],
  ];
  const refusedPutBack = async (text: RegExp) => {
    for (const [name, set] of sets()) {
      save({ keptSets: [set], maintenance: OFF, keptOp: undefined });
      if (typeof set.folder === 'string') fs.mkdirSync(set.folder, { recursive: true });
      const before = JSON.stringify(rawReg());
      expect(await putBack(ID, 'set-1'), name).toMatchObject({ success: false, status: 409, error: expect.stringMatching(text) });
      expect(JSON.stringify(rawReg()), name).toBe(before);
    }
  };

  it('Put back of a copy, a main and a folder is refused while the join is pending', async () => {
    await pending();
    await refusedPutBack(PENDING);
    docker.main.fail = '';
    await runFleetCopyTick();
    expect(bot().fleetJoin).toMatchObject({ host: 'main.invalid' });
    expect(joinOwed(bot())).toBeNull();
    expect(env().DATA_BACKEND_URL).toMatch(LIST);
  });

  it('Put back and Start on a new database name the owed join before they ask for Off', async () => {
    await pending();
    for (const state of ['running', 'maintenance']) {
      save({ keptSets: [sets()[0][1]], maintenance: { ...OFF, state }, keptOp: undefined });
      expect(await putBack(ID, 'set-1'), state).toMatchObject({ success: false, status: 409, error: expect.stringMatching(PENDING) });
      expect(await admitNewStart(ID), state).toMatchObject({ ok: false, answer: { error: expect.stringMatching(PENDING) } });
    }
  });

  it('Put back is refused where the URL pin could not be removed, so the old URL is still stored', async () => {
    h.onWrite = f => { if (f.endsWith('storage.json') && !bot().fleetDb) throw new Error('EROFS'); };
    await pasted();
    await settled();
    h.onWrite = null;
    save({ fleetDbReplicaSeed: undefined });
    expect(env().DATA_BACKEND_URL).toBe(OLD_URL);
    await refusedPutBack(PENDING);
  });

  it('Put back is refused on a copy with no join code', async () => {
    writeState(main({ fleetDb: undefined, laneStoppedAt: undefined, envVars: { OTHER: 'kept' }, fleetDbReplica: KEPT_COPY }), { OTHER: 'kept' });
    await refusedPutBack(/no join code, so the manager has no database list/);
  });

  it('Maintenance from an unsettled order that began at Off is refused before its record is written', async () => {
    await pending();
    const m = { ...OFF, state: 'maintenance', settled: false, prior: { state: 'off', message: '' }, orderedAt: 'before' };
    save({ maintenance: m });
    expect((await runMaintenanceOrder(ID, 'maintenance', 'again')).text).toMatch(PENDING);
    expect(rawReg().maintenance).toEqual(m);
    expect(startsFromOff(undefined)).toBe(false);
    expect(startsFromOff({ ...m, settled: true } as any)).toBe(false);
    expect(startsFromOff({ ...m, prior: { state: 'running', message: '' } } as any)).toBe(false);
  });

  it('the text promises the 5-minute try only while the watcher makes it', async () => {
    await pending();
    expect(joinOwedText(bot())).toContain('the manager tries again every 5 minutes, and Join');
    const op = { op: 'put-back', set: 's', stamp: 's', startedAt: 'x', parts: ['folder'], dataDir: 'd', outDir: 'o', inDir: 'i', offMessage: '', sharers: [], step: 'recorded' };
    const reg = rawReg();
    for (const over of [{ keptOp: op }, { migrate: { to: 'file', phase: 'waiting', jobIds: [] } }]) {
      fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { [ID]: { ...reg, ...over } } }, null, 2));
      docker.events.length = 0;
      await runFleetCopyTick();
      expect(docker.events).not.toContain('main-probe');
      expect(joinOwedText(bot())).toMatch(/so the bot does not start; press Join with the current main's join code on the Database screen$/);
    }
    fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { [ID]: { ...reg, keptOp: { ...op, op: 'delete' } } } }, null, 2));
    expect(joinOwedText(bot())).toContain('every 5 minutes');
    docker.events.length = 0;
    await runFleetCopyTick();
    expect(docker.events).toContain('main-probe');
  });

  it('while the join is owed, a tick tries the join once and neither writes the list nor reads the address list', async () => {
    await pending();
    docker.events.length = 0;
    await runFleetCopyTick();
    expect(docker.events.filter(e => e === 'main-probe')).toHaveLength(1);
    expect(docker.events).not.toContain('address-read');
    expect(env().DATA_BACKEND_URL).toBeUndefined();
  });

  it('a secret in the reason is stored and answered as ***', async () => {
    await pending();
    const join = bot().fleetJoin!;
    containerManager.updateInstanceFleetJoin(ID, { ...join, pending: { ...join.pending!, error: 'refused with Own-Machine-Secret-01 in it' } });
    expect(rawReg().fleetJoin.pending.error).toBe('refused with *** in it');
    expect(JSON.stringify(joinView(bot()))).not.toContain('Own-Machine-Secret-01');
  });

  it('an unreadable code of a joined copy still reads unreadable', async () => {
    await pasted();
    await settled();
    save({ fleetJoin: { ...rawReg().fleetJoin, code: '' } });
    expect(joinView(bot())).toMatchObject({ codeUnreadable: true });
  });

  it('Re-seed of a stopped copy names Join', async () => {
    await pending();
    docker.main.fail = '';
    docker.statusProbe = null;
    docker.running = 'false';
    expect(await fleetReplica.reseedStandby(bot())).toEqual({ success: false, error: "The standby container is not running, so it cannot be verified as an unpromoted copy; press Join with the current main's join code on the Database screen, which starts it" });
  });

  it('Re-seed of a copy that does not answer names Join', async () => {
    await pending();
    docker.main.fail = '';
    docker.copy = null;
    expect((await fleetReplica.reseedStandby(bot())).error).toMatch(/nothing was changed\. Join with the current main's join code starts a copy that is stopped\.$/);
  });

  it('the Dismiss question of a copy whose service did not start names Join', async () => {
    h.upFail = 'compose up failed';
    await pasted();
    await settled();
    docker.running = 'false';
    expect((await fleetReplica.cancelReplicaSeed(bot())).error).toContain("Dismissing this note keeps the copy, and pressing Join with the current main's join code on the Database screen starts its container.");
  });

  it('a Re-seed that stopped and could not start the copy again names Join', async () => {
    await pending();
    docker.main.fail = '';
    docker.running = 'false';
    docker.slotFail = 'ERROR:  no slot';
    h.upFail = 'compose up failed';
    expect(await fleetReplica.reseedStandby(bot())).toEqual({ success: true, started: true });
    await settled();
    expect(bot().fleetDbReplicaSeed?.lastError).toMatch(/starting the copy again also failed \(.*\), so press Join with the current main's join code on the Database screen, which starts it$/);
  });

  it('Remove of a copy that does not answer does not send the operator to Start', async () => {
    await pending();
    h.copyMute = true;
    const r = await fleetReplica.removeFleetReplica(bot());
    expect(r.error).toContain("If it keeps not answering, stop the copy's container with docker stop a-fleet-postgres-replica (Stop refuses an instance that is not running), then Remove replica");
  });

  it('Take over starts the stopped copy through the real start, and says what to press when docker cannot', async () => {
    await pending();
    docker.running = 'false';
    h.execs.length = 0;
    h.upFail = 'compose up failed';
    expect((await takeOverMain(ID)).text).toMatch(/^The copy's container is stopped and did not start \(.*compose up failed.*\); nothing was changed\. Once docker can start it, press Take over again\.$/);
    h.upFail = '';
    h.execs.length = 0;
    docker.copy = null;
    const r = await takeOverMain(ID);
    expect(h.execs.filter(c => c.includes('up -d fleet-postgres-replica'))).toHaveLength(1);
    expect(r.text).toMatch(/press Take over again; nothing was changed$/);
    expect(r.text).not.toContain('start the instance');
    expect(bot().fleetDbReplica).toBeDefined();
  });
});

describe('R3: the mark that a lane stopped the running bot', () => {
  it('survives the rejoin, and Running starts the bot once it is joined', async () => {
    await switchTick(Date.now());
    await settled();
    expectJoined();
    expect(rawReg().laneStoppedAt).toBe(MARK);
    const r = await runMaintenanceOrder(ID, 'running', '');
    expect(h.starts).toEqual(['maintenance']);
    expect(r.settled).toBe(true);
    expect(bot().maintenance).toMatchObject({ state: 'running', settled: true });
    expect(rawReg().laneStoppedAt).toBeUndefined();
  });

  it('a Running refused in the half state keeps it', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
    expect((await runMaintenanceOrder(ID, 'running', '')).text).toMatch(PENDING);
    expect(rawReg().laneStoppedAt).toBe(MARK);
    docker.main.fail = '';
    await runFleetCopyTick();
    await runMaintenanceOrder(ID, 'running', '');
    expect(h.starts).toEqual(['maintenance']);
  });

  it('Off ends it on the copy', async () => {
    await pasted();
    await settled();
    await runMaintenanceOrder(ID, 'off', '');
    expect(rawReg().laneStoppedAt).toBeUndefined();
  });

  it('Stop ends it on the copy', async () => {
    await pasted();
    await settled();
    await containerManager.stopBot(ID);
    expect(rawReg().laneStoppedAt).toBeUndefined();
  });

  it('a copy whose bot no lane stopped is not started by Running', async () => {
    writeState(main({ laneStoppedAt: undefined }), { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: OLD_URL, OTHER: 'kept' });
    await pasted();
    await settled();
    expect(await note()).toContain('choose Running on the State screen, then press Start on the bot screen if it is still stopped');
    await runMaintenanceOrder(ID, 'running', '');
    expect(h.starts).toEqual([]);
  });
});

describe('R4: the copy with no join code and no mode key, as the live fleet holds it', () => {
  const OWED = /^This machine holds a live copy of main\.invalid:15432's database and no join code, so the manager has no database list for the bot and does not start it; press Join with the current main's join code on the Database screen/;
  beforeEach(() => { broken(); });

  it('every lane refuses and points at Join', async () => {
    await expectHeld(OWED);
    expect(joinView(bot())).toEqual({ owed: expect.stringMatching(OWED) });
  });

  it('a pasted Join repairs it, and then Start is open', async () => {
    const r = await joinFleet(bot(), fakeJoinCode());
    expect(r).toMatchObject({ success: true, message: expect.stringContaining('from its next start; press Start on the bot screen to start it.') });
    expectJoined();
  });

  it('a Join cut after its record is saved stays held and is retried', async () => {
    h.modeFail = 'killed';
    expect((await joinFleet(bot(), fakeJoinCode())).success).toBe(false);
    expect(bot().fleetJoin?.pending).toBeDefined();
    expect(env().DATA_BACKEND).toBeUndefined();
    await expectHeld(PENDING);
    h.modeFail = '';
    await runFleetCopyTick();
    expectJoined();
  });

  it('with the mode key set by hand, a build mints no database', async () => {
    broken({ envVars: { OTHER: 'kept', DATA_BACKEND: 'postgres' } });
    envManager.setEnvVars(ID, { DATA_BACKEND: 'postgres' });
    expect(containerManager.ensureFleetDataBackend(bot())).toBeNull();
    await expectHeld(OWED);
    expect(env().DATA_BACKEND_URL).toBeUndefined();
  });

  it('Remove replica keeps the bot from starting on files', async () => {
    expect(await fleetReplica.removeFleetReplica(bot())).toMatchObject({ success: true });
    expect(bot().fleetDbReplica).toBeUndefined();
    await expectHeld(PENDING);
  });

  it('a files bot with no copy still cannot join', async () => {
    broken({ fleetDbReplica: undefined });
    expect(joinOwed(bot())).toBeNull();
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: false, error: expect.stringContaining('This bot keeps its data in JSON files') });
  });

  it('a joined copy whose operator set the mode key to file is refused as before', async () => {
    const j = fakeJoin();
    broken({ fleetJoin: { code: fakeJoinCode(), host: j.host, port: j.port, db: j.db, fp: j.fp, machine: j.machine, joinedAt: 'x' } });
    expect(joinOwed(bot())).toBeNull();
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: false, error: expect.stringContaining('This bot keeps its data in JSON files') });
  });
});

describe('a decommission is no rebuild', () => {
  it('removes both keys, saves no join, holds no lane and ends the mark', async () => {
    writeState(main({}, { handover: undefined }), { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: OLD_URL, OTHER: 'kept' });
    const r = await fleetReplica.decommissionFleetDb(ID);
    expect(r).toMatchObject({ success: true, envNote: expect.stringContaining('DATA_BACKEND_URL and DATA_BACKEND were removed from this instance\'s env vars, so the manager now reads it as a files bot and passes it no database') });
    expect(env().DATA_BACKEND).toBeUndefined();
    expect(env().DATA_BACKEND_URL).toBeUndefined();
    expect(rawReg().envVars).toEqual({ OTHER: 'kept' });
    expect(rawReg().fleetJoin).toBeUndefined();
    expect(rawReg().laneStoppedAt).toBeUndefined();
    expect(readKind(bot())).toEqual({ kind: 'json' });
    expect(containerManager.startPreflightRefusal(ID)).toBeNull();
    expect(containerManager.buildPreflightRefusal(ID)).toBeNull();
  });
});

describe('a copy in the half state becomes the main', () => {
  it('the adopt ends the half state and keeps the kept code as the old main', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    await pasted();
    await settled();
    expect(containerManager.adoptFleetDbReplicaAsPrimary(ID, undefined, undefined, { machine: 'yundera', generation: 2 }, 'pw')).toEqual({ success: true });
    expect(joinOwed(bot())).toBeNull();
    expect(bot().fleetJoin).toBeUndefined();
    expect(bot().fleetDb).toMatchObject({ containerName: 'a-fleet-postgres-replica', formerMain: { code: fakeJoinCode(), host: 'main.invalid', generation: 2 } });
    expect(rawReg().laneStoppedAt).toBe(MARK);
  });
});

describe('NM106: the steps of an owed join', () => {
  const copyStarts = () => h.execs.filter(c => c.includes('up -d'));
  const unrecorded = (why: string) => `The join code is saved, but the manager could not record that the join finished (${why}), so the bot does not start yet. The manager tries again within 5 minutes; Join with the current main's join code tries now.`;
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('the wait for a started copy reads it a last time exactly at its limit, and not after', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    let done = false;
    const read = readCopyFactsWhenUp({ containerName: 'x' }).then(r => { done = true; return r; });
    await vi.advanceTimersByTimeAsync(29);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(await read).toEqual({ ok: false, reason: 'its record has no database identity to read it with' });
  });

  it('Join starts no container for a copy whose volume was cleared', async () => {
    broken({ fleetDbReplica: { ...REPLICA, copyCleared: true } });
    docker.running = 'false';
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: true });
    expect(copyStarts()).toEqual([]);
  });

  it('a stopped copy whose join is not owed is not started', async () => {
    broken({ fleetJoin: fakeJoinRecord() });
    docker.running = 'false';
    expect(await startOwedCopy(bot())).toBeNull();
    expect(copyStarts()).toEqual([]);
  });

  it.each([
    { name: 'the start throws', reason: 'registry gone', apply: async () => { throw new Error('registry gone'); } },
    { name: 'the start fails and gives no reason', reason: 'no reason given', apply: async () => ({ success: false }) },
  ])('Join says the stopped copy did not start when $name', async ({ reason, apply }) => {
    broken();
    docker.running = 'false';
    vi.spyOn(containerManager, 'applyFleetDbReplicaService').mockImplementationOnce(apply);
    expect(await joinFleet(bot(), fakeJoinCode())).toEqual({
      success: false,
      error: `The copy on this machine is stopped and did not start (${reason}), so the manager can't confirm it belongs to the database in this join code; the bot's database list was not written. Once docker can start it, press Join with the current main's join code again.`,
    });
  });

  it('a retry that fails for the recorded reason writes nothing', async () => {
    owed();
    docker.main.fail = 'psql: error: nm46 same reason';
    await runFleetCopyTick();
    expect(bot().fleetJoin?.pending?.error).toBe(UNREACHED('nm46 same reason'));
    h.snapshots.length = 0;
    docker.events.length = 0;
    await runFleetCopyTick();
    expect(docker.events).toContain('main-probe');
    expect(h.snapshots).toEqual([]);
  });

  it('a reason that cannot be recorded is logged with the cause', async () => {
    owed();
    docker.main.fail = 'psql: error: nm46 unrecorded';
    h.onWrite = (f, d) => { if (f.endsWith('instances.json') && d.includes('nm46 unrecorded')) throw new Error('ENOSPC'); };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runFleetCopyTick();
    expect(errors.mock.calls.map(c => c[0])).toContain(`[FleetCopy] a: the reason the join did not finish could not be recorded (ENOSPC): ${UNREACHED('nm46 unrecorded')}`);
  });

  it.each(['postgres', ' Postgres '])('a mode key that already reads "%s" is not written again', async value => {
    broken({ envVars: { OTHER: 'kept', DATA_BACKEND: value } });
    envManager.setEnvVars(ID, { DATA_BACKEND: value });
    h.modeFail = 'ENOSPC';
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: true });
    expect(bot().fleetJoin?.pending).toBeUndefined();
    expect(env().DATA_BACKEND).toBe(value);
  });

  it('a join record that goes away before the end is no success', async () => {
    broken();
    h.onWrite = (f, d) => {
      if (!f.endsWith('storage.json') || !d.includes('DATA_BACKEND_URL')) return;
      h.onWrite = null;
      fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { [ID]: { ...rawReg(), fleetJoin: undefined } } }, null, 2));
    };
    expect(await joinFleet(bot(), fakeJoinCode())).toEqual({ success: false, error: unrecorded('the join record is gone') });
  });

  it('a Database URL that changed before the end keeps the join owed', async () => {
    broken();
    vi.spyOn(containerManager, 'markPendingApplyIfRunning').mockImplementationOnce(async () => { envManager.setEnvVars(ID, { DATA_BACKEND_URL: OLD_URL }); });
    expect(await joinFleet(bot(), fakeJoinCode())).toEqual({ success: false, error: unrecorded('the Database URL does not hold the database list') });
    expect(bot().fleetJoin?.pending).toBeDefined();
  });

  it('a stored list with a line break after it still ends the join', async () => {
    broken();
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: true });
    const stored = `${env().DATA_BACKEND_URL}\n`;
    envManager.setEnvVars(ID, { DATA_BACKEND_URL: stored });
    containerManager.updateInstanceFleetJoin(ID, { ...bot().fleetJoin!, pending: { since: MARK } });
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({ success: true });
    expect(bot().fleetJoin?.pending).toBeUndefined();
    expect(env().DATA_BACKEND_URL).toBe(stored);
  });

  it('Join on a bot with no state order says to press Start', async () => {
    broken({ maintenance: undefined });
    expect(await joinFleet(bot(), fakeJoinCode())).toMatchObject({
      success: true, message: 'Joined the main at main.invalid:15432. The bot uses the 2 database address(es) from its next start; press Start on the bot screen to start it.',
    });
  });

  it.each([
    { name: 'a Join that is not owed', over: { fleetJoin: fakeJoinRecord(), envVars: { OTHER: 'kept', DATA_BACKEND: 'postgres' } }, opts: {}, end: 'nothing was changed. Start the instance and try again.' },
    { name: "the watcher's own try", over: { fleetJoin: fakeJoinRecord({ pending: { since: MARK } }) }, opts: { auto: true }, end: "Join with the current main's join code starts a copy that is stopped." },
  ])('$name reads a copy that does not answer once and does not wait for it', async ({ over, opts, end }) => {
    broken(over);
    COPY_WAIT.ms = 300;
    docker.copy = null;
    const r = await joinFleet(bot(), fakeJoinCode(), opts);
    expect(r.success).toBe(false);
    expect((r as { error: string }).error.endsWith(end)).toBe(true);
    expect(docker.events.filter(e => e === 'copy-facts')).toHaveLength(1);
  });

  it('Join says what happens next when the owed list cannot be written', async () => {
    broken();
    h.onWrite = (f, d) => { if (f.endsWith('storage.json') && d.includes('DATA_BACKEND_URL')) throw new Error('EROFS'); };
    expect(await joinFleet(bot(), fakeJoinCode())).toEqual({
      success: false, error: "The join code is saved, but the Database URL could not be written (EROFS). The manager tries again within 5 minutes; Join with the current main's join code tries now.",
    });
  });
});

describe('NM106: what the watcher, Remove replica and the refusals say of an owed join', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const change = (over: Record<string, unknown>) => fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { [ID]: { ...rawReg(), ...over } } }, null, 2));
  /** The watcher's lines about a join that did not finish. */
  const failedLines = () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    return () => warn.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[FleetCopy] Contabo: joining'));
  };
  const FAILED = (reason: string) => `[FleetCopy] Contabo: joining main.invalid at main.invalid:15432 did not finish: ${UNREACHED(reason)}`;

  it('the end of the lane-stop mark says why it was not saved when the registry becomes unreadable after the mark was read', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let loads = 0;
    h.onState = f => (f.endsWith('instances.json') && ++loads > 1 ? { kind: 'broken' as const, error: 'x' } : null);
    expect(() => containerManager.clearLaneStop(ID)).toThrow(/^The instance registry \(instances\.json\) cannot be read/);
    h.onState = null;
    expect(rawReg().laneStoppedAt).toBe(MARK);
  });

  it('the watcher tries no join and logs none when the kept code is gone', async () => {
    owed({ code: '', host: 'nocode.invalid', machine: 'nocode.invalid', fp: '' });
    const lines = failedLines();
    await runFleetCopyTick();
    expect(lines()).toEqual([]);
    expect(bot().fleetJoin?.pending).toBeDefined();
  });

  it('the watcher logs a join that did not finish once per reason', async () => {
    owed();
    const lines = failedLines();
    docker.main.fail = 'psql: error: nm46 reason one';
    await runFleetCopyTick();
    expect(lines()).toEqual([FAILED('nm46 reason one')]);
    await runFleetCopyTick();
    expect(lines()).toEqual([FAILED('nm46 reason one')]);
    docker.main.fail = 'psql: error: nm46 reason two';
    await runFleetCopyTick();
    expect(lines()).toEqual([FAILED('nm46 reason one'), FAILED('nm46 reason two')]);
  });

  it('the watcher logs a join that finished and tells the open pages', async () => {
    owed();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const told = vi.spyOn(containerManager, 'broadcastBotUpdated');
    await runFleetCopyTick();
    expect(log.mock.calls.map(c => c[0])).toContain('[FleetCopy] Contabo: joined main.invalid at main.invalid:15432; its database list is written');
    expect(told.mock.calls).toEqual([[ID]]);
    expect(bot().fleetJoin?.pending).toBeUndefined();
  });

  it('the watcher logs the same reason again when a later join is owed', async () => {
    const lines = failedLines();
    owed();
    docker.main.fail = 'psql: error: nm46 reason three';
    await runFleetCopyTick();
    expect(lines()).toEqual([FAILED('nm46 reason three')]);
    docker.main.fail = '';
    await runFleetCopyTick();
    expect(bot().fleetJoin?.pending).toBeUndefined();
    owed();
    docker.main.fail = 'psql: error: nm46 reason three';
    await runFleetCopyTick();
    expect(lines()).toEqual([FAILED('nm46 reason three'), FAILED('nm46 reason three')]);
  });

  it('the tick that finishes a join reads an address list the join could not read again', async () => {
    owed({ addressesReadAt: undefined });
    docker.addressFail = 'psql: error: ERROR:  out of memory';
    await runFleetCopyTick();
    expect(bot().fleetJoin?.pending).toBeUndefined();
    expect(bot().fleetJoin?.addressesError).toBe('The list of the other databases could not be read from the main (ERROR:  out of memory); the manager tries again within 5 minutes.');
  });

  it('Remove of a joined copy that does not answer names both ways to stop it', async () => {
    broken({ fleetJoin: fakeJoinRecord() });
    h.copyMute = true;
    expect((await fleetReplica.removeFleetReplica(bot())).error).toContain('stop the copy\'s container with docker stop a-fleet-postgres-replica (Stop refuses an instance that is not running), or Start the bot and then stop it with "Also stop its database" ticked, then Remove replica');
  });

  it('Remove replica says the manager still tries to join when the kept code cannot be removed', async () => {
    broken({ fleetJoin: fakeJoinRecord({ pending: { since: MARK } }) });
    h.onWrite = (f, d) => { if (f.endsWith('instances.json') && JSON.parse(d).instances[ID].fleetJoin?.code === '') throw new Error('ENOSPC'); };
    expect(await fleetReplica.removeFleetReplica(bot())).toEqual({
      success: true, warning: 'The kept join code could not be removed (ENOSPC), so the manager still tries to join with it every 5 minutes.',
    });
  });

  it.each([
    { name: 'names its database', copy: REPLICA, running: 'true' as const, db: 'smdb' },
    { name: 'names no database', copy: { ...REPLICA, db: undefined }, running: 'false' as const, db: '' },
  ])('Remove of a copy with no join code, whose record $name, leaves a join record with no code', async ({ copy, running, db }) => {
    broken({ fleetDbReplica: copy });
    docker.running = running;
    expect(await fleetReplica.removeFleetReplica(bot())).toMatchObject({ success: true });
    expect(rawReg().fleetJoin).toEqual({
      host: 'main.invalid', port: 15432, db, fp: '', machine: 'main.invalid', joinedAt: expect.any(String), code: '', pending: { since: expect.any(String) },
    });
  });

  it.each([
    { name: 'before the join removes the old URL', joined: false },
    { name: 'after the join keeps the list', joined: true },
  ])('Finish retire of an app that declares no database any more, $name', async ({ joined }) => {
    h.onWrite = f => { if (f.endsWith('storage.json') && !bot().fleetDb) throw new Error('EROFS'); };
    await pasted();
    await settled();
    expect(bot().fleetDbReplicaSeed).toMatchObject({ parked: true, pinsUnretired: ['DATA_BACKEND_URL'] });
    h.onWrite = null;
    if (joined) await runFleetCopyTick();
    const list = env().DATA_BACKEND_URL;
    expect(list.includes('@main.invalid:15432/')).toBe(joined);
    change({ sourceUrl: 'https://example.invalid/other/app' });
    expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
    expect(env().DATA_BACKEND_URL).toBe(joined ? list : undefined);
    expect(env()).toMatchObject({ DATA_BACKEND: 'postgres', OTHER: 'kept' });
    expect(YAML.parse(fs.readFileSync(COMPOSE, 'utf-8')).services.bot.environment).toEqual({ DATA_BACKEND: 'postgres' });
    expect(bot().fleetDbReplicaSeed?.pinsUnretired).toBeUndefined();
  });

  describe('Finish retire of an app that declares no database any more, by what the stored URL names', () => {
    const LOGIN = 'postgresql://smdb:app%2Cpa%25ss@';
    const MAIN_URL = `${LOGIN}main.invalid:15432/smdb?sslmode=verify-full&sslrootcert=/data/db-certs/x.crt`;
    const COPY_ROW = { machine: 'copy', host: 'copy.invalid', port: 15432, cert: COPY_PEM, fallback: true };
    const seed = (keys: string[]) => ({
      purpose: 'reseed-stale-primary', phase: 'preparing', startedAt: 1, updatedAt: 1, publicHost: 'old.invalid', hostPort: 15433, primaryHost: 'main.invalid',
      primaryPort: 15432, slot: 'fleet_standby_a', committed: true, parked: true, lastError: 'x', pinsUnretired: keys,
    });
    const joined = (join: Record<string, unknown>, vars: Record<string, string>) => writeState(main({
      fleetDb: undefined, laneStoppedAt: undefined, fleetJoin: fakeJoinRecord(join), fleetDbReplica: REPLICA, fleetDbReplicaSeed: seed(Object.keys(vars).filter(k => k.endsWith('_URL'))),
    }), { DATA_BACKEND: 'postgres', ...vars });
    const undeclared = { sourceUrl: 'https://example.invalid/other/app' };
    const unsure = (keys: string) => `he manager can't confirm whether the stored ${keys} names the retired database or the ones this bot joined, so nothing was removed there. Read the value in this instance's environment variables: when it names the retired database, remove it there and Finish retire again; otherwise Dismiss this`;

    it('keeps the list of a main on the same manager', async () => {
      joined({}, { DATA_BACKEND_URL: OLD_URL });
      const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
      reg.instances.m = main({ id: 'm', sanitizedName: 'm', displayName: 'M', titleName: 'M' }, {
        containerName: 'm-fleet-postgres', handover: undefined, replication: { role: 'smdb_join', password: 'x', hostPort: 15432, publicHost: 'main.invalid', certHost: 'main.invalid' },
      });
      fs.writeFileSync(REGISTRY, JSON.stringify(reg, null, 2));
      expect(await writeEnvList(ID)).toMatchObject({ changed: true });
      const list = env().DATA_BACKEND_URL;
      expect(list).toContain('@m-fleet-postgres:5432/');
      reg.instances.a.sourceUrl = undeclared.sourceUrl;
      fs.writeFileSync(REGISTRY, JSON.stringify(reg, null, 2));
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
      expect(env().DATA_BACKEND_URL).toBe(list);
    });

    it.each([
      { name: 'came', before: [], after: [COPY_ROW] },
      { name: 'went', before: [COPY_ROW], after: [] },
    ])('keeps the list when a copy $name after it was written', async ({ before, after }) => {
      joined({ addresses: before }, { DATA_BACKEND_URL: OLD_URL });
      await writeEnvList(ID);
      const list = env().DATA_BACKEND_URL;
      expect(list.includes('@copy.invalid:15432/')).toBe(before.length > 0);
      change({ ...undeclared, fleetJoin: { ...rawReg().fleetJoin, addresses: after } });
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
      expect(env().DATA_BACKEND_URL).toBe(list);
      expect(bot().fleetDbReplicaSeed?.pinsUnretired).toBeUndefined();
    });

    it("keeps the list that names only this machine's copy while the join names the copy's own address", async () => {
      const own = { host: 'old.invalid', port: 15433 };
      joined({ ...own, code: fakeJoinCode(own) }, { DATA_BACKEND_URL: OLD_URL });
      await writeEnvList(ID);
      const list = `${LOGIN}a-fleet-postgres-replica:5432/smdb?sslmode=no-verify`;
      expect(env().DATA_BACKEND_URL).toBe(list);
      change(undeclared);
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
      expect(env().DATA_BACKEND_URL).toBe(list);
    });

    it.each([
      { name: 'the taken-over copy the old main ran in', join: {}, url: `${LOGIN}a-fleet-postgres-replica:5432/smdb?sslmode=no-verify` },
      { name: 'a container of another name before the join is done', join: { pending: { since: MARK } }, url: `${LOGIN}older-name-fleet-postgres:5432/smdb` },
      { name: 'the taken-over copy the old main ran in while no new copy is on record', join: {}, url: `${LOGIN}a-fleet-postgres-replica:5432/smdb?sslmode=no-verify`, record: { fleetDbReplica: undefined } },
      { name: 'the copy on record under an earlier name of the bot', join: {}, url: `${LOGIN}older-fleet-postgres-replica:5432/smdb`, record: { fleetDbReplica: { ...REPLICA, containerName: 'older-fleet-postgres-replica' } } },
    ])('removes the URL of $name', async ({ join, url, record }) => {
      joined(join, { DATA_BACKEND_URL: url });
      change({ ...undeclared, ...record });
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
      expect(env()).toEqual({ DATA_BACKEND: 'postgres' });
    });

    it.each([
      { name: 'names neither database', join: {}, url: `${LOGIN}elsewhere.invalid:5432/smdb` },
      { name: 'names the main and the retired database', join: {}, url: `${MAIN_URL},${LOGIN}a-fleet-postgres:5432/smdb` },
      { name: 'names the main with another login', join: {}, url: MAIN_URL.replace('smdb:app', 'other:app') },
      { name: 'names another database on the main', join: {}, url: MAIN_URL.replace('/smdb?', '/other?') },
      { name: 'names the main while the join code does not decode', join: { code: 'x' }, url: MAIN_URL },
      { name: 'is an address with no postgresql:// before it', join: {}, url: 'main.invalid:15432/smdb' },
      { name: "names this machine's copy and a database the join does not name", join: {}, url: `${LOGIN}a-fleet-postgres-replica:5432/smdb,${LOGIN}elsewhere.invalid:5432/smdb` },
      { name: "names the main with this bot's login and again with another login", join: {}, url: `${MAIN_URL},${MAIN_URL.replace('smdb:app', 'other:app')}` },
      { name: "names this bot's database on the main and another one there", join: {}, url: `${MAIN_URL},${MAIN_URL.replace('/smdb?', '/other?')}` },
    ])('keeps a value that $name, says so, and finishes once the operator removed it', async ({ join, url }) => {
      joined(join, { DATA_BACKEND_URL: url });
      change(undeclared);
      const deployed = fs.readFileSync(COMPOSE, 'utf-8');
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: false, error: `T${unsure('DATA_BACKEND_URL')}` });
      expect(env().DATA_BACKEND_URL).toBe(url);
      expect(fs.readFileSync(COMPOSE, 'utf-8')).toBe(deployed);
      expect(bot().fleetDbReplicaSeed).toMatchObject({ pinsUnretired: ['DATA_BACKEND_URL'], lastError: `the stale database was retired, but t${unsure('DATA_BACKEND_URL')}` });
      containerManager.removeEnvKeyEverywhere(ID, 'DATA_BACKEND_URL');
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
    });

    it('keeps the saved compose warning while it cannot tell what the value names, and clears it once the key is gone', async () => {
      joined({}, { DATA_BACKEND_URL: OLD_URL });
      change(undeclared);
      const composeUrl = () => YAML.parse(fs.readFileSync(COMPOSE, 'utf-8')).services.bot.environment.DATA_BACKEND_URL;
      const deployedUrl = composeUrl();
      expect(deployedUrl).toBeTruthy();
      fs.mkdirSync(`${COMPOSE}.tmp`);
      try {
        expect(await fleetReplica.finishPinsRetire(bot())).toMatchObject({ success: false });
      } finally {
        fs.rmdirSync(`${COMPOSE}.tmp`);
      }
      const saved = bot().fleetDbPinsWarning;
      expect(saved).toContain(`could not be removed from ${COMPOSE}`);
      envManager.setEnvVars(ID, { DATA_BACKEND_URL: `${LOGIN}elsewhere.invalid:5432/smdb` });
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: false, error: `T${unsure('DATA_BACKEND_URL')}` });
      expect(composeUrl()).toBe(deployedUrl);
      expect(bot().fleetDbPinsWarning).toBe(saved);
      envManager.deleteEnvVar(ID, 'DATA_BACKEND_URL');
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
      expect(composeUrl()).toBeUndefined();
      expect(bot().fleetDbPinsWarning).toBeUndefined();
    });

    it('removes a value of spaces only, which names no database', async () => {
      joined({}, { DATA_BACKEND_URL: '   ' });
      expect(env().DATA_BACKEND_URL).toBe('   ');
      change(undeclared);
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
      expect(env()).toEqual({ DATA_BACKEND: 'postgres' });
    });

    it('names both keys it kept, apart', async () => {
      const elsewhere = `${LOGIN}elsewhere.invalid:5432/smdb`;
      joined({}, { DATA_BACKEND_URL: elsewhere, READ_URL: elsewhere });
      change(undeclared);
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: false, error: `T${unsure('DATA_BACKEND_URL, READ_URL')}` });
      expect(env()).toEqual({ DATA_BACKEND: 'postgres', DATA_BACKEND_URL: elsewhere, READ_URL: elsewhere });
    });

    it('names a key it kept and the compose file that still sets a key the re-seed did not record', async () => {
      joined({}, { DATA_BACKEND_URL: OLD_URL, READ_URL: `${LOGIN}elsewhere.invalid:5432/smdb` });
      change({ fleetDbReplicaSeed: seed(['READ_URL']) });
      fs.mkdirSync(`${COMPOSE}.tmp`);
      try {
        expect(await fleetReplica.finishPinsRetire(bot())).toEqual({
          success: false, error: `T${unsure('READ_URL')}. The database env pins could not be removed from ${COMPOSE}, which still set them: every start passes them to the bot, pointing it at the retired database, until those files are edited or rewritten`,
        });
      } finally {
        fs.rmdirSync(`${COMPOSE}.tmp`);
      }
    });

    it('names a key it kept beside one the store did not let go', async () => {
      joined({}, { DATA_BACKEND_URL: OLD_URL, READ_URL: `${LOGIN}elsewhere.invalid:5432/smdb` });
      change(undeclared);
      h.onWrite = f => { if (f.endsWith('storage.json')) throw new Error('EROFS'); };
      expect(await fleetReplica.finishPinsRetire(bot())).toEqual({
        success: false, error: `DATA_BACKEND_URL could still not be removed (EROFS). Finish retire again once the store can be written. Also, t${unsure('READ_URL')}`,
      });
      expect(bot().fleetDbReplicaSeed?.pinsUnretired).toEqual(['DATA_BACKEND_URL', 'READ_URL']);
      expect(bot().fleetDbReplicaSeed?.lastError).toContain(`. Also, t${unsure('READ_URL')}`);
    });
  });

  it('a join code pasted with line breaks still joins on a retry', async () => {
    h.onEvent = e => { if (e === 'copy-up') { h.onEvent = null; docker.main.fail = 'psql: error: connection refused'; } };
    const c = fakeJoinCode();
    await fleetReplica.reseedStalePrimary(bot(), `${c.slice(0, 30)}\n ${c.slice(30)}`, 'old.invalid', 15433, true);
    await settled();
    expect(bot().fleetJoin?.pending).toBeDefined();
    expect(bot().fleetJoin?.code).toBe(c);
    docker.main.fail = '';
    await runFleetCopyTick();
    expectJoined();
  });

  it('the text of an owed join names a reason only when one is recorded, without its last full stop', () => {
    const text = (why: string) => `This machine's own database was replaced by the one on main.invalid (main.invalid:15432), and the bot's database list is not written yet${why}, so the bot does not start; the manager tries again every 5 minutes, and Join with the current main's join code on the Database screen tries now`;
    owed();
    expect(joinOwedText(bot())).toBe(text(''));
    owed({ pending: { since: MARK, error: 'The main did not answer.' } });
    expect(joinOwedText(bot())).toBe(text(' (The main did not answer)'));
  });

  it('a bot in Off with an owed join may be put in Off again, and not in Maintenance', () => {
    owed();
    change({ maintenance: { ...main().maintenance, state: 'off' } });
    expect(switchStateRefusal(bot(), 'off')).toBeNull();
    expect(switchStateRefusal(bot(), 'maintenance')).toMatch(PENDING);
  });
});
