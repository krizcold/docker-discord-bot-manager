import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM73: a replication port is a reason to recreate a database container only when the port the container publishes
// for 5432 differs from the one the synced compose names. Docker is nm72-fake.ts; the lanes run real.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm73-port-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40) };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/dockerClient')>();
  const { fake } = await import('./nm72-fake');
  const listing = () => Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service }));
  return {
    ...real,
    buildImage: async () => {},
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
    imageState: async () => 'present',
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('simple-git', () => {
  const make = () => {
    const client: any = { env: () => client, log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }), revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'), raw: async () => '' };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  const fetchSourceHeld = async () => ({ hasUpdates: false, behindBy: 0 });
  return {
    ...real,
    getSource: (id: string) => ({ id, url: 'https://github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetJoin', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetJoin')>()), sendAddresses: async () => ({ state: 'applied' }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { portReason, REPLICATION_REASON, restartLine, unknownPortLine } from '../../src/instance/dbImagePin';
import { composeCalls, fake } from './nm72-fake';
import { botFiles, DB, D_REF } from './nm72-bot';
import { SMDB } from './migrate-fake';

const ID = 'b1';
const { registryPath, stored, composeFile, services, setRecord, reset, runningBot } = botFiles(h, ID);
const PORT = 15432;
const REPLICATION = { role: 'smdb_join', password: 'join-pw', hostPort: PORT, publicHost: 'main.invalid', certHost: 'main.invalid' };
const REPLICA = 'b1-fleet-postgres-replica';
const PORT_READ = '{{json .HostConfig.PortBindings}}';

const forced = (from: number) => composeCalls(from, 'up').filter(c => c.includes('--force-recreate'));
const logged = () => vi.spyOn(containerManager.getBotLogCollector(ID), 'addLog');
const lines = (spy: ReturnType<typeof logged>, start: string) => spy.mock.calls.map(c => String(c[0])).filter(l => l.startsWith(start));
const restarts = (spy: ReturnType<typeof logged>) => lines(spy, '[Database] Restarting the database container');
const published = (name: string): string[] => (JSON.parse(fake.containers[name].def).ports ?? []).map(String);

/** The compose as a build that knows nothing of replication writes it: the service named `key` without its 5432 port. */
function dropPort(key: string): void {
  const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
  const ports = (c.services[key].ports ?? []).filter((p: unknown) => !String(p).endsWith(':5432'));
  if (ports.length > 0) c.services[key].ports = ports;
  else delete c.services[key].ports;
  fs.writeFileSync(composeFile(), YAML.stringify(c));
}

type Lane = 'Update' | 'Restart' | 'Start';
const LANES: Lane[] = ['Update', 'Restart', 'Start'];

/** Runs one production lane; Start runs on a bot whose app container exited while its database kept running. */
async function runLane(lane: Lane): Promise<void> {
  if (lane === 'Update') {
    expect((await containerManager.pullAndRebuild(ID)).success).toBe(true);
    return;
  }
  if (lane === 'Restart') {
    expect((await containerManager.restartBot(ID)).success).toBe(true);
    return;
  }
  for (const [name, c] of Object.entries(fake.containers)) if (name !== DB && name !== REPLICA) c.state = 'exited';
  expect((await containerManager.startBot(ID)).success).toBe(true);
}

/** Leaves the compose as the build before the lane would: the Update lane's own build writes it; the others get it written here. */
function asBuilt(lane: Lane, key: string): void {
  if (lane !== 'Update') dropPort(key);
}

beforeEach(() => {
  reset();
  vi.restoreAllMocks();
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe.each(LANES)('NM73 the replication port in the %s lane', (lane) => {
  it('a running database that publishes the port is not recreated when the compose before the start lacks it, and the file ends with the port', async () => {
    await runningBot({ replication: REPLICATION });
    expect(published(DB)).toEqual([`${PORT}:5432`]);
    asBuilt(lane, 'fleet-postgres');
    const db = { ...fake.containers[DB] };
    const log = logged();
    const from = fake.calls.length;
    await runLane(lane);
    expect(forced(from)).toEqual([]);
    expect(restarts(log)).toEqual([]);
    expect(fake.containers[DB]).toEqual(db);
    expect(services()['fleet-postgres'].ports).toEqual([`${PORT}:5432`]);
  }, 30_000);

  it('replication just enabled on a container that publishes no port recreates it once, for the port opened', async () => {
    await runningBot();
    expect(published(DB)).toEqual([]);
    setRecord({ replication: REPLICATION });
    const before = fake.containers[DB].created;
    const log = logged();
    const from = fake.calls.length;
    await runLane(lane);
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(restarts(log)).toEqual([restartLine(DB, portReason(String(PORT), true))]);
    expect(fake.containers[DB].created).toBeGreaterThan(before);
    expect(published(DB)).toEqual([`${PORT}:5432`]);
  }, 30_000);

  it('replication disabled while the container still publishes the port recreates it once, for the port closed', async () => {
    await runningBot({ replication: REPLICATION });
    setRecord({ replication: undefined });
    const before = fake.containers[DB].created;
    const log = logged();
    const from = fake.calls.length;
    await runLane(lane);
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(restarts(log)).toEqual([`[Database] Restarting the database container ${DB} to apply the replication port ${PORT}, closed; the bots that use it lose their connection until it answers`]);
    expect(fake.containers[DB].created).toBeGreaterThan(before);
    expect(published(DB)).toEqual([]);
    expect(services()['fleet-postgres'].ports).toBeUndefined();
  }, 30_000);

  it('a port read docker does not answer owes no restart, logs that it can\'t confirm the port, and leaves the database running', async () => {
    await runningBot();
    setRecord({ replication: REPLICATION });
    const base = fake.extra;
    fake.extra = (cmd, args, stdin) => {
      if (cmd === 'docker' && args.includes(PORT_READ)) return { code: 1, out: '', err: 'Cannot connect to the Docker daemon' };
      return base?.(cmd, args, stdin);
    };
    const db = { ...fake.containers[DB] };
    const log = logged();
    const from = fake.calls.length;
    await runLane(lane);
    expect(forced(from)).toEqual([]);
    expect(restarts(log)).toEqual([]);
    expect(lines(log, "[Database] The manager can't confirm")).toEqual([unknownPortLine(DB, 'Cannot connect to the Docker daemon', true)]);
    expect(fake.containers[DB]).toEqual(db);
    expect(fake.containers[DB].state).toBe('running');
  }, 30_000);

  it('a port read docker does not answer on a database owed a restart for another reason recreates it once, and no line says it was left running', async () => {
    await runningBot();
    setRecord({ replication: REPLICATION, restartOwed: REPLICATION_REASON });
    const base = fake.extra;
    fake.extra = (cmd, args, stdin) => {
      if (cmd === 'docker' && args.includes(PORT_READ)) return { code: 1, out: '', err: 'Cannot connect to the Docker daemon' };
      return base?.(cmd, args, stdin);
    };
    const log = logged();
    const from = fake.calls.length;
    await runLane(lane);
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(restarts(log)).toEqual([restartLine(DB, REPLICATION_REASON)]);
    expect(lines(log, "[Database] The manager can't confirm")).toEqual([unknownPortLine(DB, 'Cannot connect to the Docker daemon', true, REPLICATION_REASON)]);
    expect(log.mock.calls.map(c => String(c[0])).filter(l => l.includes('left running') || l.includes('left as it was'))).toEqual([]);
    expect(published(DB)).toEqual([`${PORT}:5432`]);
  }, 30_000);
});

it('NM111: a database restarted for its port alone that does not answer is named with nothing owed after it', async () => {
  await runningBot();
  setRecord({ replication: REPLICATION });
  fake.unready = [DB];
  const log = logged();
  await containerManager.restartBot(ID);
  expect(lines(log, `[Database] The database container ${DB} did not answer`)).toEqual([`[Database] The database container ${DB} did not answer within 0 seconds of its start`]);
}, 30_000);

/** b1 built and started with no managed database, then given a standby that opens its port. */
async function standbyBot(): Promise<void> {
  fake.images['postgres:16-alpine'] = { id: 'sha256:old', digests: [D_REF] };
  fs.mkdirSync(`${h.dir}/bots/${ID}/env`, { recursive: true });
  fs.writeFileSync(registryPath(), JSON.stringify({ instances: { [ID]: {
    id: ID, sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB,
    envVars: {}, lastBuiltCommit: 'f'.repeat(40), updateToken: 'tok-b1-0123456789', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
  } } }));
  envManager.setEnvVars(ID, { DATA_BACKEND: 'file' });
  expect((await containerManager.buildBot(ID)).success).toBe(true);
  expect((await containerManager.startBot(ID)).success).toBe(true);
  const reg = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
  reg.instances[ID].fleetJoin = { code: 'join-code', host: 'main.invalid', port: 5432, db: 'smdb', fp: 'f'.repeat(64), machine: 'main', joinedAt: '2026-12-18T00:00:00.000Z' };
  reg.instances[ID].fleetDbReplica = { containerName: REPLICA, volume: 'b1-fleet-postgres-replica-data', user: 'smdb', db: 'smdb', slot: 's1', primaryHost: 'main.invalid', primaryPort: 5432, publicHost: 'copy.invalid', hostPort: PORT, certHost: REPLICA, image: D_REF, definitionVersion: 1 };
  fs.writeFileSync(registryPath(), JSON.stringify(reg));
  expect(await containerManager.applyFleetDbReplicaService(ID)).toEqual({ success: true });
  expect(fake.containers[REPLICA]).toMatchObject({ service: 'fleet-postgres-replica', state: 'running' });
  expect(published(REPLICA)).toEqual([`${PORT}:5432`]);
}

describe('NM73 the standby service', () => {
  it('a running standby that publishes its port is not recreated when the compose before the start lacks it, and the file ends with the port', async () => {
    await standbyBot();
    dropPort('fleet-postgres-replica');
    const copy = { ...fake.containers[REPLICA] };
    const log = logged();
    const from = fake.calls.length;
    await runLane('Restart');
    expect(forced(from)).toEqual([]);
    expect(restarts(log)).toEqual([]);
    expect(fake.containers[REPLICA]).toEqual(copy);
    expect(services()['fleet-postgres-replica'].ports).toEqual([`${PORT}:5432`]);
    expect(stored().fleetDbReplica.restartOwed).toBeUndefined();
  }, 30_000);

  it('a standby whose record names a new port while its container publishes the old one is recreated once, for the port opened', async () => {
    await standbyBot();
    const reg = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
    reg.instances[ID].fleetDbReplica.hostPort = PORT + 1;
    fs.writeFileSync(registryPath(), JSON.stringify(reg));
    const before = fake.containers[REPLICA].created;
    const log = logged();
    const from = fake.calls.length;
    await runLane('Restart');
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres-replica']);
    expect(restarts(log)).toEqual([restartLine(REPLICA, portReason(String(PORT + 1), true))]);
    expect(fake.containers[REPLICA].created).toBeGreaterThan(before);
    expect(published(REPLICA)).toEqual([`${PORT + 1}:5432`]);
  }, 30_000);

  it('a standby whose record no longer publishes while its container still does is recreated once, for the port closed', async () => {
    await standbyBot();
    const reg = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
    delete reg.instances[ID].fleetDbReplica.publicHost;
    fs.writeFileSync(registryPath(), JSON.stringify(reg));
    const before = fake.containers[REPLICA].created;
    const log = logged();
    const from = fake.calls.length;
    await runLane('Restart');
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres-replica']);
    expect(restarts(log)).toEqual([restartLine(REPLICA, portReason(String(PORT), false))]);
    expect(fake.containers[REPLICA].created).toBeGreaterThan(before);
    expect(published(REPLICA)).toEqual([]);
  }, 30_000);
});
