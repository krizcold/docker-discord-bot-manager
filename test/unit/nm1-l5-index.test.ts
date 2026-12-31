import { describe, expect, it, vi } from 'vitest';
import { TEST_WAIT_MS } from './wait';

const h = vi.hoisted(() => ({ started: 0, stopped: 0, dbStart: vi.fn(), dbStop: vi.fn(), boot: [] as string[], locksError: '', stackLook: vi.fn(async () => {}) }));

vi.mock('child_process', () => { const mod = { execSync: () => '' }; return { ...mod, default: mod }; });
vi.mock('../../src/webui/server', () => ({ startServer: () => { h.boot.push('server'); return { wss: { clients: new Set() } }; } }));
vi.mock('../../src/docker/dockerClient', () => ({ checkDockerConnection: async () => true }));
vi.mock('../../src/docker/containerManager', () => ({
  syncContainerStates: async () => {}, resetTransientStatuses: () => { h.boot.push('mark'); }, resumeLanes: () => { h.boot.push('resume'); }, settleCutWork: () => { h.boot.push('settle'); }, beginShutdown: () => {}, loadOpRecords: () => {},
  removeCutAdds: () => { h.boot.push('adds'); },
}));
vi.mock('../../src/source/sourceManager', () => ({
  seedDefaultSources: async () => {},
  removeLeftGitLocks: () => { h.boot.push('locks'); if (h.locksError) throw new Error(h.locksError); },
}));
vi.mock('../../src/source/sourceUpdater', () => ({ startSourceUpdater: () => {}, stopSourceUpdater: () => {} }));
vi.mock('../../src/instance/instanceUpdater', () => ({ startInstanceUpdater: () => {}, stopInstanceUpdater: () => {} }));
vi.mock('../../src/instance/dbImageSchedule', () => ({ startDbImageSchedule: h.dbStart, stopDbImageSchedule: h.dbStop }));
vi.mock('../../src/instance/fleetBackup', () => ({
  startFleetBackupScheduler: () => {}, stopFleetBackupScheduler: () => {}, waitForInFlightLanes: () => new Promise(() => {}),
}));
vi.mock('../../src/instance/fleetReplica', () => ({ parkInterruptedReplicaSeeds: async () => {} }));
vi.mock('../../src/instance/fleetCopyWatch', () => ({ startFleetCopyWatch: () => {}, stopFleetCopyWatch: () => {} }));
vi.mock('../../src/instance/memorySend', () => ({ startMemorySend: () => {}, stopMemorySend: () => {} }));
vi.mock('../../src/instance/firstRepos', () => ({ startFirstRepos: () => {}, stopFirstRepos: () => {} }));
vi.mock('../../src/instance/fleetSwitch', () => ({ startFleetSwitchTick: () => {}, stopFleetSwitchTick: () => {} }));
vi.mock('../../src/instance/fleetMove', () => ({}));
vi.mock('../../src/instance/migrate', () => ({ resumeMigrations: () => {} }));
vi.mock('../../src/instance/chain', () => ({ resumeChains: () => { h.boot.push('chains'); } }));
vi.mock('../../src/instance/maintenance', () => ({
  startMaintenanceReconciler: () => { h.started++; h.boot.push('reconciler'); },
  stopMaintenanceReconciler: () => { h.stopped++; },
}));
vi.mock('../../src/manager/selfUpdate', () => ({ firstStackLook: h.stackLook }));
vi.mock('../../src/docker/stateReconciler', () => ({ startStateReconciler: () => {}, stopStateReconciler: () => {} }));
vi.mock('../../src/casaos/detector', () => ({ getDeploymentMode: async () => 'casaos' }));
vi.mock('../../src/config/fileModes', () => ({ warnOnOpenDataRoot: async () => {} }));

describe('the manager entry point', () => {
  it('starts the maintenance reconciler at boot and stops it on SIGTERM', async () => {
    const handlers: Record<string, (...a: unknown[]) => void> = {};
    const on = vi.spyOn(process, 'on').mockImplementation(((ev: string, fn: any) => { handlers[ev] = fn; return process; }) as any);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await import('../../src/index');
      await vi.waitFor(() => expect(h.started).toBe(1), TEST_WAIT_MS);
      // NM86: a cut lane is run again before the reconciler or a request can reach its bot, on clones no lock blocks.
      expect(h.boot).toEqual(['mark', 'locks', 'adds', 'server','resume', 'chains', 'settle', 'reconciler']);
      expect(h.stopped).toBe(0);
      handlers.SIGTERM();
      expect(h.stopped).toBe(1);
    } finally {
      on.mockRestore();
      exit.mockRestore();
      log.mockRestore();
    }
  });

  it('starts the database image schedule at boot and stops it on SIGTERM', async () => {
    vi.resetModules();
    h.dbStart.mockClear();
    h.dbStop.mockClear();
    const handlers: Record<string, (...a: unknown[]) => void> = {};
    const on = vi.spyOn(process, 'on').mockImplementation(((ev: string, fn: any) => { handlers[ev] = fn; return process; }) as any);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await import('../../src/index');
      await vi.waitFor(() => expect(h.dbStart).toHaveBeenCalledTimes(1), TEST_WAIT_MS);
      expect(h.dbStop).not.toHaveBeenCalled();
      handlers.SIGTERM();
      expect(h.dbStop).toHaveBeenCalledTimes(1);
    } finally {
      on.mockRestore();
      exit.mockRestore();
      log.mockRestore();
    }
  });

  it('M10-14 68: takes up the chains that wait every 30 s, with a timer that does not keep the process alive', async () => {
    vi.resetModules();
    h.boot.length = 0;
    const timers: Array<{ run: () => void; ms?: number; unrefs: number }> = [];
    const on = vi.spyOn(process, 'on').mockImplementation((() => process) as any);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const every = vi.spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms?: number) => {
      const timer = { run, ms, unrefs: 0, unref() { timer.unrefs++; return timer; } };
      timers.push(timer);
      return timer;
    }) as any);
    try {
      await import('../../src/index');
      await vi.waitFor(() => expect(h.boot).toContain('reconciler'), TEST_WAIT_MS);
      expect(h.boot.filter(b => b === 'chains')).toHaveLength(1);
      const taken = timers.filter(({ run }) => {
        const before = h.boot.length;
        run();
        return h.boot.slice(before).includes('chains');
      });
      expect(taken).toMatchObject([{ ms: 30_000, unrefs: 1 }]);
      taken[0].run();
      expect(h.boot.filter(b => b === 'chains')).toHaveLength(3);
    } finally {
      every.mockRestore();
      on.mockRestore();
      exit.mockRestore();
      log.mockRestore();
    }
  });

  it('NM182: looks at its own stack at boot, before anybody asks for the version', async () => {
    vi.resetModules();
    h.stackLook.mockClear();
    const on = vi.spyOn(process, 'on').mockImplementation((() => process) as any);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await import('../../src/index');
      await vi.waitFor(() => expect(h.stackLook).toHaveBeenCalledTimes(1), TEST_WAIT_MS);
    } finally {
      on.mockRestore();
      exit.mockRestore();
      log.mockRestore();
    }
  });

  it('NM86: names a git lock removal that failed in the log and goes on with the start', async () => {
    vi.resetModules();
    h.boot.length = 0;
    h.locksError = 'sources.json holds an empty entry';
    const on = vi.spyOn(process, 'on').mockImplementation((() => process) as any);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await import('../../src/index');
      await vi.waitFor(() => expect(h.boot).toContain('reconciler'), TEST_WAIT_MS);
      expect(warn.mock.calls).toEqual([['[Init] Git lock removal did not complete: sources.json holds an empty entry']]);
      expect(h.boot).toEqual(['mark', 'locks', 'adds', 'server','resume', 'chains', 'settle', 'reconciler']);
    } finally {
      h.locksError = '';
      on.mockRestore();
      exit.mockRestore();
      log.mockRestore();
      warn.mockRestore();
    }
  });
});
