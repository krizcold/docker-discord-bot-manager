import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM147: an operation of a bot that begins while instances.json cannot be read is refused with the registry's own
// sentence and changes nothing; the same operation runs once the file reads again.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm147-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => h.mode,
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/dockerClient')>();
  const { fake } = await import('./nm72-fake');
  const listing = () => Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service }));
  return {
    ...real,
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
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
    sourceHoldsCommit: async () => true,
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => (await import('./migrate-fake')).hookMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as fleetBackup from '../../src/instance/fleetBackup';
import * as fleetReplica from '../../src/instance/fleetReplica';
import * as fleetReplication from '../../src/instance/fleetReplication';
import * as fleetSwitch from '../../src/instance/fleetSwitch';
import * as keptData from '../../src/instance/keptData';
import * as maintenance from '../../src/instance/maintenance';
import * as migrate from '../../src/instance/migrate';
import { DB_IMAGE_TIMING, updateDatabaseImage } from '../../src/instance/dbImage';
import { forgetReport } from '../../src/instance/botReport';
import { createServers } from '../../src/webui/server';
import { fsList, handleTerminalMessage } from '../../src/webui/terminal';
import { takeUpCutWork } from '../../src/instance/cutWork';
import * as selfUpdate from '../../src/manager/selfUpdate';
import { breakAtLookup, countReads } from './nm165-registry';
import { m, resetMigrate } from './migrate-fake';
import { fake } from './nm72-fake';
import { DB, D_REF, E_REF } from './nm72-bot';
import { buildBench } from './nm86-bot';

const cm = containerManager;
const { stored, reset, writeBot, runningBot } = buildBench(h);
const REGISTRY = path.join(h.dir, 'instances.json');
const OPS = path.join(h.dir, 'active-ops.json');
const NOT_JSON = '{ not json';
const SENTENCE = 'The instance registry \\(instances\\.json\\) cannot be read, so the bot list is unknown and every change is refused\\. Repair or replace instances\\.json \\([^)]*\\)\\.';
const FAULT = expect.stringMatching(new RegExp(`^${SENTENCE}$`));
const REFUSED = expect.stringMatching(new RegExp(`^${SENTENCE} Nothing was changed\\.$`));
const LONG = 60_000;

const breakRegistry = () => fs.writeFileSync(REGISTRY, NOT_JSON);
/** The docker calls since `from` that change something. */
const changes = (from: number) => fake.calls.slice(from).filter(c => !/^(ps|inspect|image inspect|images|volume inspect|container inspect|version|info)\b/.test(c));
const patchRecord = (patch: Record<string, unknown>) => {
  const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
  Object.assign(reg.instances.b1, patch);
  fs.writeFileSync(REGISTRY, JSON.stringify(reg));
};
const order = (state: 'running' | 'maintenance' | 'off') => new Promise<{ admission: any; result?: any }>((resolve, reject) => {
  maintenance.orderMaintenance('b1', state, '', result => resolve({ admission: { accepted: true }, result }))
    .then(admission => { if (!admission.accepted) resolve({ admission }); }, reject);
});

beforeEach(() => {
  resetMigrate();
  reset();
  forgetReport('b1');
  fs.rmSync(OPS, { force: true });
  cm.loadOpRecords();
  Object.assign(cm.UPDATE_CHECK, { boundMs: LONG, waitingMs: LONG });
  Object.assign(DB_IMAGE_TIMING, { readyMs: 2000, pauseMs: 20 });
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM147 an operation that begins while instances.json cannot be read', () => {
  type Op = { name: string; before?: () => unknown; run: () => Promise<unknown>; refused: unknown; done: unknown };
  const failed = { success: false, error: REFUSED };
  const good = expect.objectContaining({ success: true });
  const ops: Op[] = [
    { name: 'Build', run: () => cm.buildBot('b1'), refused: failed, done: good },
    { name: 'Start', before: () => cm.stopBot('b1'), run: () => cm.startBot('b1'), refused: failed, done: good },
    { name: 'Apply', before: () => cm.buildBot('b1'), run: () => cm.startBot('b1'), refused: failed, done: good },
    { name: 'Stop', run: () => cm.stopBot('b1'), refused: failed, done: good },
    { name: 'Restart', run: () => cm.restartBot('b1'), refused: failed, done: good },
    { name: 'Update', run: () => cm.pullAndRebuild('b1'), refused: failed, done: good },
    { name: 'Delete', run: () => cm.deleteBot('b1', true).catch(err => ({ thrown: err.message })), refused: { thrown: REFUSED }, done: true },
    { name: 'the state order', run: () => order('maintenance'), refused: { admission: { accepted: false, status: 503, error: REFUSED } }, done: { admission: { accepted: true }, result: expect.objectContaining({ settled: true }) } },
    {
      name: 'the database image step', before: () => { fake.pullTo = { id: 'sha256:pg2', digests: [E_REF] }; },
      run: () => updateDatabaseImage('b1', 'main'), refused: failed, done: expect.objectContaining({ success: true, restarted: true }),
    },
  ];

  it.each(ops)('$name: refused with the registry\'s sentence, docker is asked to change nothing, and it runs once the file reads again', async ({ before, run, refused, done }) => {
    await runningBot();
    await before?.();
    const good = fs.readFileSync(REGISTRY, 'utf-8');
    const opsBefore = fs.readFileSync(OPS, 'utf-8');
    const containers = structuredClone(fake.containers);
    const log = cm.getBotLogCollector('b1');
    const logged = [log.opName, log.opState, log.getLogs().length];
    breakRegistry();
    const from = fake.calls.length;
    expect(await run()).toEqual(refused);
    expect(changes(from)).toEqual([]);
    expect(fake.containers).toEqual(containers);
    expect(fs.readFileSync(REGISTRY, 'utf-8')).toBe(NOT_JSON);
    expect(fs.readFileSync(OPS, 'utf-8')).toBe(opsBefore);
    expect([log.opName, log.opState, log.getLogs().length]).toEqual(logged);
    expect(cm.isBotBusy('b1')).toBeNull();
    fs.writeFileSync(REGISTRY, good);
    expect(await run()).toEqual(done);
    expect(changes(from).length + (stored()?.maintenance ? 1 : 0)).toBeGreaterThan(0);
  }, LONG);

  it('a note about an operation that a restart cut stays', async () => {
    await runningBot(false);
    fs.writeFileSync(OPS, JSON.stringify({ b1: { op: 'build', startedAt: '2026-12-25T00:00:00.000Z' } }));
    cm.loadOpRecords();
    breakRegistry();
    await cm.startBot('b1');
    await cm.stopBot('b1');
    expect(cm.cutOpOf('b1')).toEqual({ op: 'build', startedAt: '2026-12-25T00:00:00.000Z' });
  }, LONG);

  it('a running operation is named first', async () => {
    writeBot(false);
    let free!: () => void;
    const held = cm.withExternalBotOp('b1', 'decommission', () => new Promise<void>(resolve => { free = resolve; }));
    breakRegistry();
    const BUSY = "Operation 'decommission' is already in progress for this bot";
    await expect(cm.startBot('b1')).rejects.toThrow(BUSY);
    await expect(cm.stopBot('b1')).rejects.toThrow(BUSY);
    free();
    await held;
  });

  const lane = async () => ({ success: true, text: 'ran' });
  const kept = { success: false, status: 503, error: REFUSED };
  const others: Array<[string, () => Promise<unknown>, unknown]> = [
    ['an operation another module owns', () => cm.withExternalBotOp('b1', 'x', async () => 'ran').catch(err => err.message), REFUSED],
    ['a state order run by a lane', () => maintenance.runMaintenanceOrder('b1', 'off', ''), { settled: false, text: FAULT }],
    ['a migration', () => migrate.runMigration('b1', 'file', 'press'), { accepted: false, status: 503, error: REFUSED }],
    ['a switch lane', () => fleetSwitch.runLane('b1', 'handover', lane), { success: false, status: 503, text: REFUSED }],
    ['a switch lane from its route', () => fleetSwitch.startLane('b1', 'handover', lane, () => {}), { success: false, status: 503, text: REFUSED }],
    ['Start on a new database', () => keptData.startOnNewDatabase('b1'), kept],
    ['Put back', () => keptData.putBack('b1', 's1'), kept],
    ['Delete of kept data', () => keptData.deleteKept('b1', 's1'), kept],
    ['Keep it', () => keptData.keepKept('b1'), kept],
    ['Enable of replication', () => fleetReplication.enableFleetReplication({ id: 'b1' } as any, 'db.example.test'), { success: false, error: REFUSED }],
    ['the retirement of the database', () => fleetReplica.decommissionFleetDb('b1'), { success: false, error: REFUSED }],
    ['a restore', () => fleetBackup.restoreFleetBackup('b1', 'x.dump'), expect.objectContaining({ success: false, error: REFUSED })],
    ['a backup now', () => fleetBackup.backupNow('b1'), { success: false, error: expect.stringMatching(new RegExp(`^${SENTENCE} No backup was made$`)) }],
  ];
  it.each(others)('%s: refused in the form its caller reads', async (_name, run, answer) => {
    writeBot();
    breakRegistry();
    const from = fake.calls.length;
    expect(await run()).toEqual(answer);
    expect(fake.calls.slice(from)).toEqual([]);
    expect(cm.isBotBusy('b1')).toBeNull();
  });

  it('a bot that a readable file does not list is still not found', async () => {
    fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {} }));
    const missing = { success: false, error: 'Bot not found' };
    expect(await cm.buildBot('b1')).toEqual(missing);
    expect(await cm.startBot('b1')).toEqual(missing);
    expect(await cm.stopBot('b1')).toEqual(missing);
    expect(await cm.pullAndRebuild('b1')).toEqual(missing);
    expect(await cm.restartBot('b1')).toEqual(missing);
    expect(await cm.deleteBot('b1')).toBe(false);
    expect(await updateDatabaseImage('b1', 'main')).toEqual(missing);
    expect(await order('off')).toEqual({ admission: { accepted: false, status: 404, error: 'Bot not found' } });
    expect(await maintenance.runMaintenanceOrder('b1', 'off', '')).toEqual({ settled: false, text: 'Bot not found' });
    expect(await migrate.runMigration('b1', 'file', 'press')).toEqual({ accepted: false, status: 404, error: 'Bot not found' });
    expect(await keptData.startOnNewDatabase('b1')).toEqual({ success: false, status: 404, error: 'Bot not found' });
    expect(await fleetBackup.backupNow('b1')).toEqual({ success: false, error: 'Bot not found. No backup was made' });
  });
});

describe('NM147 a Restart whose instances.json stops reading while its stop runs', () => {
  it('the start names the file and not a missing bot', async () => {
    await runningBot(false);
    fake.extra = (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'compose' && args.includes('down')) breakRegistry();
      return undefined;
    };
    const r = await cm.restartBot('b1');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(new RegExp(`^${SENTENCE}`));
    expect(r.error).not.toMatch(/Nothing was changed|not found/);
  }, LONG);
});

describe('NM147 a step of an operation that already holds the bot when instances.json stops reading', () => {
  it('its maintenance check names the file, and a bot that a readable file does not list is still not found', async () => {
    await runningBot(false);
    const answers = await cm.withExternalBotOp('b1', 'restore', async () => {
      breakRegistry();
      const broken = await maintenance.requireMaintenance('b1', 'database');
      fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {} }));
      return [broken, await maintenance.requireMaintenance('b1', 'database')];
    });
    expect(answers).toEqual([{ ok: false, error: FAULT }, { ok: false, error: 'Bot not found' }]);
  }, LONG);

  it('its two writes of a database service name the file, as a reason inside the sentence around it, and a bot that is gone is still not found', async () => {
    await runningBot(false);
    const db = { containerName: DB, user: 'smdb', db: 'smdb', volume: 'v', password: 'pw' } as any;
    const from = fake.calls.length;
    const both = async () => [await cm.writeFleetDbService('b1', db), await cm.attachFleetDbService('b1')];
    const answers = await cm.withExternalBotOp('b1', 'migrate', async () => {
      breakRegistry();
      const broken = await both();
      fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {} }));
      return [...broken, ...await both()];
    });
    const reason = expect.stringMatching(/^The instance registry \(instances\.json\) cannot be read, .*\)$/);
    expect(answers).toEqual([{ success: false, error: reason }, { success: false, error: reason }, { success: false, error: 'Bot not found' }, { success: false, error: 'Bot not found' }]);
    expect(changes(from)).toEqual([]);
  }, LONG);

  it('its stop, its state order and its read of the container name the file and not a missing bot', async () => {
    await runningBot(false);
    const from = fake.calls.length;
    const answers = await cm.withExternalBotOp('b1', 'migrate', async () => {
      breakRegistry();
      return {
        stop: await cm.stopBotInOp('b1', 'migrate'),
        order: await maintenance.runOrderInOp('b1', 'off', '', 'migrate'),
        read: await cm.appContainerRunning('b1').catch(err => err.message),
      };
    });
    expect(answers).toEqual({ stop: { success: false, error: FAULT }, order: { refused: true, error: FAULT }, read: FAULT });
    expect(changes(from)).toEqual([]);
  }, LONG);

  it('its read of the container says which bot was not found when a readable file does not list it', async () => {
    fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {} }));
    await expect(cm.appContainerRunning('b1')).rejects.toThrow(/^Instance b1 not found$/);
  });
});

describe('NM165 a step in the middle of an operation whose instances.json stops reading', () => {
  const REASON = expect.stringMatching(new RegExp(`^${SENTENCE.slice(0, -2)}$`));
  it.each<[string, () => Promise<unknown>]>([
    ['the start of the database', () => cm.startFleetDbSidecar('b1')],
    ['the stop of the database', () => cm.stopFleetDbSidecar('b1')],
    ['the retirement of the database', () => cm.retireFleetDbSidecar('b1')],
    ['the start of a copy', () => cm.applyFleetDbReplicaService('b1')],
  ])('%s: the file is the reason, not a missing database', async (_name, run) => {
    writeBot();
    breakRegistry();
    const from = fake.calls.length;
    expect(await run()).toEqual({ success: false, error: REASON });
    expect(fake.calls.slice(from)).toEqual([]);
  });

  it.each<[string, () => Promise<unknown>]>([['logs', () => cm.getBotLogs('b1')], ['stats', () => cm.getBotStats('b1')]])('the read of the %s: the same', async (_name, run) => {
    writeBot();
    breakRegistry();
    expect(await run()).toEqual({ success: false, error: FAULT });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['Enable', () => fleetReplication.enableFleetReplication({ id: 'b1' } as any, 'db.example.test')],
    ['Disable', () => fleetReplication.disableFleetReplication({ id: 'b1' } as any)],
    ['New join code', () => fleetReplication.renewJoinCode({ id: 'b1' } as any)],
    ['the removal of a login', () => fleetReplication.removeCopyLogin({ id: 'b1' } as any, 'smdb_copy_x', true)],
  ])('%s, under its lock: the file is the reason, not a missing bot', async (_name, run) => {
    writeBot();
    breakAtLookup(() => cm.isBotBusy('b1') !== null);
    try {
      expect(await run()).toEqual({ success: false, error: expect.stringMatching(new RegExp(`^${SENTENCE.slice(0, -2)} \\(nothing was changed\\)$`)) });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('NM183 a build whose instances.json does not read at one of its checks', () => {
  /** Only the reads made by the function `name` find the file unreadable. */
  const failIn = (name: string) => countReads(() => new Error().stack!.includes(name));
  const compose = () => path.join(h.dir, 'bots', 'b1', 'docker-compose.yml');
  afterEach(() => { vi.restoreAllMocks(); });

  it('the pin of its database: the compose keeps the recorded image and the service key of the running container', async () => {
    await runningBot();
    const key = 'db-kept';
    fake.containers[DB].service = key;
    fake.images['postgres:16-alpine'] = { id: 'sha256:pg2', digests: [E_REF] };
    const reads = failIn('pinCompanionsForBuild');
    expect(await cm.buildBot('b1')).toMatchObject({ success: true });
    expect(reads.n).toBeGreaterThan(0);
    const services = YAML.parse(fs.readFileSync(compose(), 'utf-8')).services;
    expect(services[key]).toMatchObject({ container_name: DB, image: D_REF });
    expect(services).not.toHaveProperty('fleet-postgres');
  }, LONG);

  it('the storage of the other bots: the build fails with that reason and the deployed compose stays', async () => {
    await runningBot();
    const before = fs.readFileSync(compose(), 'utf-8');
    const reads = failIn('sharedStorageConflicts');
    expect(await cm.buildBot('b1')).toMatchObject({
      success: false,
      error: expect.stringMatching(new RegExp(`^Error: Storage shared with another bot: the storage of the compose about to be written could not be checked against other bots \\(${SENTENCE.slice(0, -2)}\\)$`)),
    });
    expect(reads.n).toBeGreaterThan(0);
    expect(fs.readFileSync(compose(), 'utf-8')).toBe(before);
  }, LONG);
});

describe('NM174 a decommission whose instances.json stops reading under its lock', () => {
  it('the file is the reason, not a missing database, and a bot with no database is still told so', async () => {
    writeBot();
    const from = fake.calls.length;
    breakAtLookup(() => cm.isBotBusy('b1') !== null);
    try {
      expect(await fleetReplica.decommissionFleetDb('b1')).toEqual({ success: false, error: REFUSED });
    } finally {
      vi.restoreAllMocks();
    }
    expect(fake.calls.slice(from)).toEqual([]);
    writeBot(false);
    patchRecord({ fleetDb: undefined });
    expect(await fleetReplica.decommissionFleetDb('b1')).toEqual({ success: false, error: 'This instance hosts no managed fleet database' });
  });
});

describe('NM147 an operation of a bot that runs as a step of another one', () => {
  const step = { success: false, error: FAULT };
  it.each<[string, () => Promise<unknown>, unknown]>([
    ['the stop of a bot', () => cm.stopBot('b1', { step: true }), step],
    ['the start of a bot', () => cm.startBot('b1', { step: true }), step],
    ['Enable after an adopt', () => fleetReplication.enableFleetReplication({ id: 'b1' } as any, 'db.example.test', undefined, undefined, { step: true }), step],
    ['the restore of Run the main here again', () => fleetBackup.restoreUnderLane('b1', 'x.dump', 'run-again'), expect.objectContaining(step)],
  ])('%s: the sentence alone, since the operation around it may have changed something', async (_name, run, answer) => {
    writeBot();
    breakRegistry();
    const from = fake.calls.length;
    expect(await run()).toEqual(answer);
    expect(fake.calls.slice(from)).toEqual([]);
  });

  it('an answer that says what was changed drops the claim, as a clause and as a sentence of its own', () => {
    expect(fleetSwitch.withoutNothing('It stopped (a.json). Nothing was changed. The database runs')).toBe('It stopped (a.json). The database runs');
    expect(fleetSwitch.withoutNothing('It stopped. Nothing was changed.')).toBe('It stopped.');
    expect(fleetSwitch.withoutNothing('It stopped; nothing was changed')).toBe('It stopped');
    expect(fleetSwitch.withoutNothing('It stopped. Nothing was changed by hand')).toBe('It stopped. Nothing was changed by hand');
  });
});

describe('NM147 a state order whose instances.json stops reading when its bot starts', () => {
  const OFF = { state: 'off', message: '', orderedAt: '2026-12-25T00:00:00.000Z', settled: true, hook: 'none', login: 'not-managed', savedByBot: null };
  const TOLD = new RegExp(` The manager could not record this: ${SENTENCE} Once the file reads again, the manager goes by the order it holds; a retry never starts the bot or its database\\.$`);
  const stoppedBot = async (sourceUrl?: string) => {
    writeBot(false, sourceUrl ? { sourceUrl } : {});
    await runningBot(false);
    expect((await cm.stopBot('b1')).success).toBe(true);
    patchRecord({ maintenance: OFF });
    fake.onUp = breakRegistry;
  };

  it('an app without hooks: the answer says that the bot runs and that this was not recorded', async () => {
    await stoppedBot('https://github.com/x/other');
    const { admission, result } = await order('running');
    expect(admission).toEqual({ accepted: true });
    expect(result.settled).toBe(false);
    expect(result.text).toMatch(/^The bot is running normally: it started\. /);
    expect(result.text).toMatch(TOLD);
    expect(fake.containers['b1-app-1'].state).toBe('running');
  }, LONG);

  it('an app with hooks, whose answer cannot be saved either: the same', async () => {
    await stoppedBot();
    const { result } = await order('running');
    expect(result.settled).toBe(false);
    expect(result.text).toMatch(/^Running is not confirmed\. The bot was started and runs\. /);
    expect(result.text).toMatch(TOLD);
  }, LONG);

  it('an app with hooks that ends right after it answered: the answer does not say that the bot runs', async () => {
    await stoppedBot();
    m.saveAnswers = [() => {
      fake.containers['b1-app-1'].state = 'exited';
      return { ok: true, status: 200, body: { success: true, saved: true } };
    }];
    const { result } = await order('running');
    expect(result.settled).toBe(false);
    expect(result.text).toMatch(/^Running is not confirmed\. The manager could not record this: /);
    expect(result.text).toMatch(TOLD);
  }, LONG);

  it('a file that stops reading just before the order begins: the refusal says that nothing was changed', async () => {
    writeBot(false);
    breakAtLookup(() => cm.isBotBusy('b1') !== null);
    try {
      expect(await order('off')).toEqual({ admission: { accepted: false, status: 503, error: REFUSED } });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('NM147 the removal of env keys', () => {
  it('a key that only the record has: the removal stops with the registry\'s sentence, and removes the key once the file reads', () => {
    writeBot(false, { envVars: { ONLY: 'v' } });
    const good = fs.readFileSync(REGISTRY, 'utf-8');
    breakRegistry();
    expect(() => cm.removeStoredEnvKeys('b1', ['ONLY'])).toThrow(new RegExp(`^${SENTENCE}$`));
    expect(cm.removeStoredEnvKeys('b1', [])).toEqual({ removed: [], stillStored: [], composeFailures: [] });
    fs.writeFileSync(REGISTRY, good);
    expect(cm.removeStoredEnvKeys('b1', ['ONLY'])).toEqual({ removed: ['ONLY'], stillStored: [], composeFailures: [] });
    expect(stored().envVars).toEqual({});
  });

  it('a key of the env store stays while the file does not read', () => {
    writeBot(false);
    envManager.setEnvVars('b1', { K: 'v' });
    breakRegistry();
    expect(() => cm.removeStoredEnvKeys('b1', ['K'])).toThrow(/^The instance registry/);
    expect(envManager.getEnvVars('b1').K).toBe('v');
  });

  it('a key left in the env store by a bot that a readable file no longer lists is removed', () => {
    writeBot(false);
    envManager.setEnvVars('b1', { K: 'v' });
    fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {} }));
    expect(cm.removeStoredEnvKeys('b1', ['K', 'ABSENT'])).toEqual({ removed: ['K'], stillStored: [], composeFailures: [] });
    expect(envManager.getEnvVars('b1')).not.toHaveProperty('K');
  });
});

describe('NM147 the routes that look a bot up', () => {
  let server: http.Server;
  let port = 0;
  const call = (method: string, url: string): Promise<{ status: number; body: any }> => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, agent: false }, res => {
      let all = '';
      res.on('data', c => { all += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode || 0, body: JSON.parse(all) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });
  beforeAll(async () => {
    server = http.createServer(createServers().socketApp);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as net.AddressInfo).port;
  });
  afterAll(async () => { await new Promise<void>(r => { server.close(() => r()); server.closeAllConnections?.(); }); });

  it.each([
    ['GET', ''], ['GET', '/b1'], ['GET', '/b1/maintenance'], ['GET', '/b1/env'], ['GET', '/b1/build-logs'], ['GET', '/b1/settings/repos'], ['GET', '/b1/settings/backups/download'],
    ['POST', '/b1/start'], ['POST', '/b1/stop'], ['POST', '/b1/build'], ['POST', '/b1/settings/repos'], ['DELETE', '/b1'],
  ])('%s /api/bots%s answers 503 with the registry\'s sentence', async (method, url) => {
    writeBot(false);
    breakRegistry();
    expect(await call(method, `/api/bots${url}`)).toEqual({ status: 503, body: { success: false, broken: true, error: FAULT } });
  });

  it.each(['/b1', '/b1/settings/repos', '/b1/maintenance'])('GET /api/bots%s answers 404 for a bot that a readable file does not list', async url => {
    fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {} }));
    expect(await call('GET', `/api/bots${url}`)).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
  });

  const COMPOSE = () => path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1', 'docker-compose.yml');
  const leftCompose = () => {
    fs.mkdirSync(path.dirname(COMPOSE()), { recursive: true });
    fs.writeFileSync(COMPOSE(), 'services:\n  app:\n    image: x\n    environment:\n      DISCORD_TOKEN: living-token\n');
  };

  it('NM165: the name check and Load envs are refused while the list cannot be read: the compose of a living bot is not offered', async () => {
    writeBot(false);
    leftCompose();
    try {
      const good = fs.readFileSync(REGISTRY, 'utf-8');
      breakRegistry();
      expect(await call('GET', '/api/validate-name?name=b1')).toEqual({ status: 503, body: { success: false, broken: true, error: FAULT } });
      expect(await call('GET', '/api/recover-envs?name=b1')).toEqual({ status: 200, body: { success: false, error: FAULT, envs: [] } });
      fs.writeFileSync(REGISTRY, good);
      expect((await call('GET', '/api/recover-envs?name=b1')).body).toMatchObject({ success: true, envs: [] });
      expect((await call('GET', '/api/validate-name?name=b1')).body).toMatchObject({ valid: true, envsAvailable: false });
    } finally {
      fs.rmSync(path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1'), { recursive: true, force: true });
    }
  });

  it('NM165: the vault says why the values of the bots are missing, in both its reads', async () => {
    writeBot(false);
    envManager.setEnvVars('b1', { K: 'v' });
    const good = fs.readFileSync(REGISTRY, 'utf-8');
    breakRegistry();
    const list = await call('GET', '/api/vault');
    expect(list.body).toMatchObject({ success: true, botsError: FAULT });
    expect(list.body.groups.map((g: any) => g.type)).toEqual(['standalone']);
    expect((await call('GET', '/api/vault/all-values')).body).toMatchObject({ success: true, values: [], botsError: FAULT });
    fs.writeFileSync(REGISTRY, good);
    const read = await call('GET', '/api/vault');
    expect(read.body).not.toHaveProperty('botsError');
    expect(read.body.groups.map((g: any) => g.id)).toContain('b1');
    const values = await call('GET', '/api/vault/all-values');
    expect(values.body).not.toHaveProperty('botsError');
    expect(values.body.values).toContainEqual({ key: 'K', value: 'v', source: 'B1' });
  });

  it('NM165: the version read carries what waits for the list, and nothing once the list reads', async () => {
    vi.spyOn(selfUpdate, 'getManagerVersion').mockResolvedValue({ supported: true } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      writeBot(false);
      const good = fs.readFileSync(REGISTRY, 'utf-8');
      breakRegistry();
      migrate.resumeMigrations();
      const r = await call('GET', '/api/manager/version');
      expect(r.body).toEqual({ success: true, supported: true, waiting: expect.stringMatching(new RegExp(`^While the list of bots cannot be read, .* ${SENTENCE}$`)) });
      fs.writeFileSync(REGISTRY, good);
      expect((await call('GET', '/api/manager/version')).body).toEqual({ success: true, supported: true });
      await takeUpCutWork();
    } finally {
      warn.mockRestore();
      vi.mocked(selfUpdate.getManagerVersion).mockRestore();
    }
  });

  const terminal = async () => {
    const sent: any[] = [];
    handleTerminalMessage({ readyState: 1, bufferedAmount: 0, send: (s: string) => sent.push(JSON.parse(s)) } as any, JSON.stringify({ type: 'terminal:start', botId: 'b1', container: 'b1-app-1' }));
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 8000, interval: 5 });
    return sent;
  };
  it('the shell and the files name the registry, and a bot that is not listed is not found', async () => {
    breakRegistry();
    expect(await terminal()).toEqual([{ type: 'terminal:error', message: FAULT }]);
    expect(await fsList('b1', 'host', '/')).toEqual({ success: false, error: FAULT });
    fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {} }));
    expect(await terminal()).toEqual([{ type: 'terminal:error', message: 'Bot not found' }]);
    expect(await fsList('b1', 'host', '/')).toEqual({ success: false, error: 'Bot not found' });
  });
});

describe('NM147 the resume of a cut operation at the manager\'s start', () => {
  it('nothing is marked or run while the file does not read, and the console says why', async () => {
    await runningBot(false);
    patchRecord({ lane: { op: 'restart', id: 'l1', wasRunning: true, startedAt: '2026-12-25T00:00:00.000Z' } });
    breakRegistry();
    const from = fake.calls.length;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let lines: string[];
    try {
      cm.resetTransientStatuses();
      cm.resumeLanes();
      migrate.resumeMigrations();
      await cm.syncContainerStates();
      lines = warn.mock.calls.map(c => String(c[0]));
    } finally {
      warn.mockRestore();
    }
    expect(lines).toEqual([
      expect.stringMatching(new RegExp(`^\\[Init\\] Transient statuses not reset: ${SENTENCE}$`)),
      expect.stringMatching(new RegExp(`^\\[Init\\] While the list of bots cannot be read, the manager can't confirm whether its restart cut a data migration, .* ${SENTENCE}$`)),
      expect.stringMatching(new RegExp(`^\\[Reconciler\\] Skipped: ${SENTENCE}$`)),
    ]);
    expect(fake.calls.slice(from)).toEqual([]);
    expect(cm.isBotBusy('b1')).toBeNull();
    expect(fs.readFileSync(REGISTRY, 'utf-8')).toBe(NOT_JSON);
    expect(fake.containers[DB]).toBeUndefined();
  }, LONG);
});
