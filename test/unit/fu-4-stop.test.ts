import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil } from './wait';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'fu-4-stop-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

// What docker runs (by instance), and every docker step the lanes take, in order.
const pg = vi.hoisted(() => ({
  events: [] as string[],
  live: {} as Record<string, string[] | null>,
  sticky: '',
  stopUnseen: false,
  standalone: {} as Record<string, string[]>,
  breakAt: '',
  breakAtStart: false,
  startOpts: [] as unknown[],
  stopOpts: [] as unknown[],
  startFails: false,
  atDrop: null as null | (() => void),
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
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return {
    ...real,
    runningNonSidecarContainers: async (id: string) => (id in pg.live ? pg.live[id] : []),
    runningInstanceContainers: async (id: string) => {
      if (id === pg.breakAt) nodeFs.writeFileSync(nodePath.join(tmp.dir, 'instances.json'), '{ not json');
      return id in pg.live ? pg.live[id] : [];
    },
    deployedComposeExists: () => true,
    startFleetDbSidecar: async () => { pg.events.push('sidecar-up'); return { success: true }; },
    // The real stop's gate: unanswered, or a record not running with nothing docker runs outside its database and standby.
    stopBot: async (id: string, opts?: { step?: boolean }) => {
      pg.stopOpts.push(opts);
      if (real.registryFault()) return real.stopBot(id, opts);
      if (pg.stopUnseen) return { success: false, error: 'Docker did not say whether the bot runs, so nothing was stopped' };
      if (real.getBot(id)?.status !== 'running' && !(pg.live[id] ?? []).some(n => !(pg.standalone[id] ?? []).includes(n))) return { success: false, error: 'Bot is not running' };
      pg.events.push(`stop:${id}`);
      pg.live[id] = [];
      return { success: true };
    },
    startBot: async (id: string, opts?: { step?: boolean }) => {
      pg.startOpts.push(opts);
      if (pg.breakAtStart) nodeFs.writeFileSync(nodePath.join(tmp.dir, 'instances.json'), '{ not json');
      if (real.registryFault()) return real.startBot(id, opts);
      pg.events.push(`start:${id}`);
      return { success: true };
    },
    retireFleetDbSidecar: async () => { pg.events.push('retire'); return { success: true }; },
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
  const execFile = vi.fn((_cmd: string, args: string[], optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (err: Error | null, stdout: string, stderr: string) => void;
    const sql = args.join(' ');
    if (args[0] === 'stop') {
      pg.events.push(`docker-stop:${args[args.length - 1]}`);
      for (const [id, names] of Object.entries(pg.live)) if (names) pg.live[id] = names.filter(n => n !== args[args.length - 1] || n === pg.sticky);
      return cb(null, '', '');
    }
    if (args[0] === 'start') {
      pg.events.push(`docker-start:${args[args.length - 1]}`);
      return pg.startFails ? cb(new Error('fail'), '', 'Error: No such container') : cb(null, '', '');
    }
    if (args[0] === 'inspect') return cb(null, 'true\n', '');
    if (args[0] === 'volume' && args[1] === 'inspect') {
      if (args[args.length - 1].endsWith('-fleet-postgres-replica-data')) return cb(new Error('fail'), '', 'Error: No such volume');
      return cb(null, '[]', '');
    }
    if (sql.includes('ALTER SYSTEM SET default_transaction_read_only = on')) { pg.events.push('fence'); return cb(null, '0\n', ''); }
    if (sql.includes('ALTER SYSTEM RESET')) { pg.events.push('lift'); return cb(null, '', ''); }
    if (sql.includes('SHOW default_transaction_read_only')) return cb(null, 'off\n', '');
    if (sql.includes('FROM pg_database WHERE datname')) return cb(null, '1\n', '');
    if (sql.includes('pg_control_system()')) return cb(null, '7001|2\n', '');
    if (sql.includes('to_regclass')) return cb(null, 'f\n', '');
    if (sql.includes('DROP DATABASE')) { pg.events.push('drop'); pg.atDrop?.(); }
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
    setTimeout(() => {
      child.stdout.end(isDump ? 'dump' : args.includes('SELECT pg_is_in_recovery()') ? 'f\n' : args.includes('IDENTIFY_SYSTEM') ? '7001|3|0/3000000|\n' : '');
      child.stderr.end('');
      setTimeout(() => child.emit('close', 0), 5);
    }, 5);
    return child;
  });
  const execFileSync = (cmd: string, args: string[], opts: any) => {
    if (cmd === 'docker' && args[0] === 'volume' && args[1] === 'inspect' && args[args.length - 1].endsWith('-fleet-postgres-replica-data')) throw new Error('Error: No such volume');
    return real.execFileSync(cmd, args, opts);
  };
  const fencedExecFile = (await import('./fence-fake')).withFence((await import('./restore-fake')).withRestoreFakes(execFile as any));
  const heldSpawn = (await import('./dump-fake')).withDumpHolder((await import('./restore-fake')).withTocFake(spawn as any));
  return { ...real, execFile: fencedExecFile, execFileSync, exec, spawn: heldSpawn, default: { ...real, execFile: fencedExecFile, execFileSync, exec, spawn: heldSpawn } };
});

import * as fs from 'fs';
import { claimDb, MAINTAINED, writeDumpMeta } from './restore-fake';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { reseedStalePrimary } from '../../src/instance/fleetReplica';
import { certSource } from '../../src/instance/fleetJoin';
import { codeFor, fixtureCert } from './join-fake';

beforeEach(() => { certSource.fetch = fixtureCert; });

const REGISTRY = path.join(tmp.dir, 'instances.json');
const DIR = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
const primary = { containerName: 'bot-a-postgres', user: 'app', db: 'app', volume: 'bot-a-pgdata' };

beforeEach(() => {
  pg.events.length = 0;
  pg.live = {};
  pg.sticky = '';
  pg.stopUnseen = false;
  pg.standalone = {};
  pg.breakAt = '';
  pg.breakAtStart = false;
  pg.startOpts = [];
  pg.stopOpts = [];
  pg.startFails = false;
  pg.atDrop = null;
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, 'old.dump'), 'dump');
  writeDumpMeta(DIR, 'old.dump');
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {
    a: { id: 'a', displayName: 'a', status: 'stopped', sourceUrl: 'https://example.invalid/fake/app', ...MAINTAINED, fleetDb: primary, fleetBackup: { enabled: false, hour: 4, keep: 7 } },
    w: { id: 'w', sanitizedName: 'bot-w', displayName: 'w', status: 'stopped', sourceUrl: 'https://example.invalid/fake/app' },
  } }, null, 2));
  fs.mkdirSync(path.join(tmp.dir, 'bots', 'a'), { recursive: true });
});
afterAll(() => { fs.rmSync(tmp.dir, { recursive: true, force: true }); });

const at = (event: string) => pg.events.indexOf(event);

describe('B14-2s: the restore stops what docker runs, whatever the record says', () => {
  it('stops a sharer whose record says stopped while docker runs it, before the fence, and starts it after (NM16 C20)', async () => {
    pg.live.w = ['bot-w-app'];
    const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    expect(at('stop:w')).toBeGreaterThanOrEqual(0);
    expect(at('stop:w')).toBeLessThan(at('fence'));
    expect(pg.events).not.toContain('docker-stop:bot-w-app');
    expect(r.steps.stopped).toEqual(['w']);
    expect(r.steps.restarted).toEqual(['w']);
    // Without keepDatabase the stop takes the live copy that w can hold.
    expect(pg.stopOpts).toEqual([{ step: true }]);
  });

  it('stops through Stop a sharer whose app is down while another of its containers runs (NM16 C21)', async () => {
    pg.live.w = ['bot-w-lavalink'];
    const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
    expect(r.error).toBeUndefined();
    expect(at('stop:w')).toBeGreaterThanOrEqual(0);
    expect(at('stop:w')).toBeLessThan(at('fence'));
    expect(pg.events).not.toContain('docker-stop:bot-w-lavalink');
    expect(r.steps.stopped).toEqual(['w']);
  });

  it('refuses before the fence when a container the gate does not count survives its stop by name (bot-w-replica)', async () => {
    pg.standalone.w = ['bot-w-replica'];
    pg.live.w = ['bot-w-replica'];
    pg.sticky = 'bot-w-replica';
    const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/bot-w-replica/);
    expect(pg.events).not.toContain('fence');
    expect(pg.events).not.toContain('drop');
  });

  it('refuses and undoes when the stop could not read docker (NM16 C22)', async () => {
    pg.live.w = ['bot-w-app'];
    pg.stopUnseen = true;
    const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
    expect(r.success).toBe(false);
    expect(r.error?.startsWith('Could not stop instance w: Docker did not say whether the bot runs, so nothing was stopped')).toBe(true);
    expect(pg.events).not.toContain('fence');
    expect(pg.events).not.toContain('drop');
  });

  it('NM147: instances.json stops reading after the first sharer was stopped: the answer names both and does not say that nothing was changed', async () => {
    const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
    reg.instances.x = { ...reg.instances.w, id: 'x', sanitizedName: 'bot-x', displayName: 'Second bot' };
    reg.instances.w.displayName = 'First bot';
    fs.writeFileSync(REGISTRY, JSON.stringify(reg));
    pg.live = { w: ['bot-w-app'], x: ['bot-x-app'] };
    pg.breakAt = 'x';
    const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
    expect(r.success).toBe(false);
    expect(r.steps.stopped).toEqual(['w']);
    expect(pg.events.filter(e => /^(stop|start):/.test(e))).toEqual(['stop:w']);
    expect(r.error).toMatch(/^Could not stop instance Second bot: The instance registry \(instances\.json\) cannot be read, .* Repair or replace instances\.json \([^)]*\); these instances were stopped and could not be restarted: First bot \(start them by hand\)$/);
    expect(r.error).not.toMatch(/nothing was changed/i);
    expect(pg.startOpts).toEqual([{ step: true }]);
    expect(pg.events).not.toContain('fence');
  });

  it('NM147: instances.json stops reading when a finished restore starts a sharer: the answer and the log line name the bot, and the line does not say that nothing was changed', async () => {
    const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
    reg.instances.w.displayName = 'First bot';
    fs.writeFileSync(REGISTRY, JSON.stringify(reg));
    pg.live.w = ['bot-w-app'];
    pg.breakAtStart = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let lines: string[];
    let r: Awaited<ReturnType<typeof fleetBackup.restoreFleetBackup>>;
    try {
      r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
      lines = error.mock.calls.map(c => String(c[0])).filter(l => l.includes('Failed to restart'));
    } finally {
      error.mockRestore();
    }
    expect(r.success).toBe(true);
    expect(pg.events).toContain('drop');
    expect(r.warning).toBe('these instances were stopped and could not be restarted: First bot (start them by hand)');
    expect(lines).toEqual([expect.stringMatching(/^\[FleetBackup\] Failed to restart First bot after restore: The instance registry \(instances\.json\) cannot be read, .* Repair or replace instances\.json \([^)]*\)\.$/)]);
  });
});

describe('M10-12: a sharer that is stopped while its live copy runs', () => {
  const COPY = 'bot-w-replica';
  const register = (change: (instances: Record<string, any>) => void) => {
    const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
    change(reg.instances);
    fs.writeFileSync(REGISTRY, JSON.stringify(reg));
  };
  beforeEach(() => {
    register((bots) => {
      bots.w.fleetDbReplica = { containerName: COPY, volume: 'bot-w-replica-data', user: 'app', db: 'app' };
      bots.x = { ...bots.w, id: 'x', sanitizedName: 'bot-x', displayName: 'x', fleetDbReplica: undefined };
    });
    pg.standalone.w = [COPY];
    pg.live.w = [COPY];
  });
  const count = (event: string) => pg.events.filter(e => e === event).length;

  it('has its copy stopped before the fence and started after the lift, and the bot stays stopped', async () => {
    const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    expect(r.warning).toBeUndefined();
    expect(at(`docker-stop:${COPY}`)).toBeGreaterThanOrEqual(0);
    expect(at(`docker-stop:${COPY}`)).toBeLessThan(at('fence'));
    expect(at(`docker-start:${COPY}`)).toBeGreaterThan(at('lift'));
    expect(count(`docker-start:${COPY}`)).toBe(1);
    expect(pg.events).not.toContain('start:w');
    expect(r.steps.stopped).toEqual([]);
    expect(r.steps.restarted).toEqual([]);
  });

  it('is "stopped now" in the question of the restore, and "running now" once its app runs too', async () => {
    const running = async () => {
      const r = await fleetBackup.previewFleetRestore('a');
      return r.success && r.instances.find(i => i.id === 'w')?.running;
    };
    expect(await running()).toBe(false);
    pg.live.w = [COPY, 'bot-w-app'];
    expect(await running()).toBe(true);
    pg.live.w = null;
    expect(await running()).toBeNull();
  });

  it('says in the question of the restore that its live copy is stopped for it, only while the copy runs and its app does not', async () => {
    const copyRunning = async () => {
      const r = await fleetBackup.previewFleetRestore('a');
      return r.success && r.instances.find(i => i.id === 'w')?.copyRunning;
    };
    expect(await copyRunning()).toBe(true);
    pg.live.w = [COPY, 'bot-w-app'];
    expect(await copyRunning()).toBeUndefined();
    pg.live.w = [];
    expect(await copyRunning()).toBeUndefined();
    pg.live.w = null;
    expect(await copyRunning()).toBeUndefined();
  });

  it('is started as before when its app ran beside the copy', async () => {
    pg.live.w = [COPY, 'bot-w-app'];
    const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
    expect(r.steps.stopped).toEqual(['w']);
    expect(r.steps.restarted).toEqual(['w']);
    expect(pg.events).toContain('start:w');
    expect(pg.events).not.toContain(`docker-start:${COPY}`);
  });

  it('is started as before when its app was listed beside the copy and Stop no longer counted it', async () => {
    pg.live.w = [COPY, 'bot-w-app'];
    pg.standalone.w = [COPY, 'bot-w-app'];
    const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
    expect(r.steps.restarted).toEqual(['w']);
    expect(pg.events).not.toContain(`docker-start:${COPY}`);
  });

  it('has only its copy started when the restore is refused before the fence', async () => {
    pg.live.x = null;
    const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Docker could not say whether instance x is running/);
    expect(count(`docker-start:${COPY}`)).toBe(1);
    expect(pg.events).not.toContain('start:w');
    expect(pg.events).not.toContain('fence');
  });

  it('has only its copy started when the restore fails past the drop, and is not named among the instances to start', async () => {
    pg.atDrop = () => { pg.live.x = ['bot-x-app']; };
    const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/bot-x-app was started outside the manager during the restore/);
    expect(r.error).not.toMatch(/stay stopped/);
    expect(count(`docker-start:${COPY}`)).toBe(1);
    expect(at(`docker-start:${COPY}`)).toBeGreaterThan(at('drop'));
    expect(pg.events).not.toContain('start:w');
  });

  it('has only its copy started when the restored tables cannot be counted, and is not named among the instances to start', async () => {
    claimDb.fail = 'counts';
    try {
      const r = await fleetBackup.restoreFleetBackup('a', 'old.dump');
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/^The dump old\.dump was restored, but /);
      expect(r.error).not.toMatch(/stay stopped/);
      expect(count(`docker-start:${COPY}`)).toBe(1);
      expect(pg.events).not.toContain('start:w');
    } finally {
      claimDb.fail = null;
    }
  });

  it('is told of when its copy does not start again, at a finished restore, a refused one and one that failed past the drop', async () => {
    const LEFT = `the live copy of w was stopped and could not be started again (start it with docker start ${COPY})`;
    pg.startFails = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const done = await fleetBackup.restoreFleetBackup('a', 'old.dump');
      expect(done.success).toBe(true);
      expect(done.warning?.endsWith(LEFT)).toBe(true);
      pg.live = { w: [COPY], x: null };
      const refused = await fleetBackup.restoreFleetBackup('a', 'old.dump');
      expect(refused.error).toMatch(/is running, so the restore was refused; the live copy/);
      expect(refused.error?.endsWith(LEFT)).toBe(true);
      pg.live = { w: [COPY], x: [] };
      pg.atDrop = () => { pg.live.x = ['bot-x-app']; };
      const failed = await fleetBackup.restoreFleetBackup('a', 'old.dump');
      expect(failed.error?.endsWith(`; ${LEFT}`)).toBe(true);
    } finally {
      error.mockRestore();
    }
  });
});

describe('B14-2s: a stale-primary re-seed asks docker whether the instance runs', () => {
  const settled = async () => {
    await pollUntil(() => containerManager.getBot('a')?.fleetDbReplicaSeed?.parked, 10);
    return containerManager.getBot('a')!;
  };
  const start = () => reseedStalePrimary(containerManager.getBot('a')!, codeFor('postgresql://replicator:fakepass@primary.invalid:5433/app'), 'standby.invalid', 5440, true);

  it('stops before the dump and the retire when docker runs the instance its record says is stopped', async () => {
    pg.live.a = ['bot-a-app'];
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/bot-a-app/);
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/nothing was destroyed/);
    expect(pg.events).not.toContain('sidecar-up');
    expect(pg.events).not.toContain('dump');
    expect(pg.events).not.toContain('retire');
  });

  it("says it can't confirm and destroys nothing when docker does not answer", async () => {
    pg.live.a = null;
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/can't confirm/);
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/nothing was destroyed/);
    expect(pg.events).not.toContain('dump');
    expect(pg.events).not.toContain('retire');
  });
});
