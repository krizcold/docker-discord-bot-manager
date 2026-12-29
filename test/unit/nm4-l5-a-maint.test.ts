import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const s = {
    inst: null as any,
    env: { vars: {} as Record<string, string>, undecryptable: [] as string[], encrypted: [] as string[], corrupt: false },
    lock: null as string | null,
    hold: false,
    deleteLane: false,
    app: true as boolean | null,
    appAfterStart: true,
    sidecar: true as boolean | null,
    db: { inRecovery: false, canLogin: true as boolean | null, sessions: 1 },
    readFail: null as string | null,
    readOpenAfterBlock: false,
    dbUp: { success: true } as { success: boolean; error?: string },
    dbUpCalls: 0,
    ensure: { ok: true } as any,
    block: { ok: true } as any,
    end: { ok: true } as any,
    open: { ok: true } as any,
    hook: (_body: any): any => ({ ok: true, status: 200, body: { success: true } }),
    hookBodies: [] as any[],
    start: { success: true } as { success: boolean; error?: string },
    stop: { success: true } as { success: boolean; error?: string },
    events: [] as string[],
    writes: [] as any[],
    failWrite: (_n: number, _rec: any): string | null => null,
    crashAt: null as string | null,
    ro: { ok: true, on: false } as any,
  };
  return s;
});

vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/env/manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/env/manager')>()),
  getEnvVarsWithStatus: () => h.env,
}));

const crash = (step: string) => { if (h.crashAt === step) { h.crashAt = null; throw new Error(`crash at ${step}`); } };

vi.mock('../../src/docker/containerManager', () => ({
  SHUTDOWN_REFUSAL: 'shutting down',
  isShuttingDown: () => false,
  registryFault: () => null,
  getBot: (id: string) => (h.inst && h.inst.id === id ? JSON.parse(JSON.stringify(h.inst)) : null),
  getAllBots: () => (h.inst ? [JSON.parse(JSON.stringify(h.inst))] : []),
  isBotBusy: () => h.lock,
  migrateRefusal: () => null, heldOrderRefusal: () => null,
  keptOpRefusal: () => null, keptSharerRefusal: () => null, keptOpOpen: () => null,
  databaseHoldRefusal: (_id: string, action: string) => (h.hold ? { success: false, error: `A database restore is running on this instance's database; ${action} is refused until it ends` } : null),
  deleteLaneRefusal: (_id: string, action: string) => (h.deleteLane ? { success: false, error: `A Delete of this instance did not finish, so its containers, image or compose may already be gone; ${action} is refused until Delete is run again` } : null),
  endOnlineWait: () => {},
  updateInstanceMaintenance: (_id: string, rec: any) => {
    const n = h.writes.length + 1;
    const err = h.failWrite(n, rec);
    if (err) throw new Error(err);
    h.writes.push(rec ? JSON.parse(JSON.stringify(rec)) : null);
    if (rec) h.inst.maintenance = JSON.parse(JSON.stringify(rec));
    else delete h.inst.maintenance;
  },
  withExternalBotOp: async (_id: string, op: string, fn: () => Promise<unknown>) => {
    if (h.lock) throw new Error(`Operation '${h.lock}' is already in progress for this bot`);
    h.lock = op;
    try { return await fn(); } finally { h.lock = null; }
  },
  appContainerRunning: async () => h.app,
  startBotInOp: async (_id: string, op: string) => {
    crash('start');
    h.events.push(`start:${op}`);
    if (h.start.success) h.app = h.appAfterStart;
    return h.start;
  },
  stopBotInOp: async (_id: string, op: string) => {
    crash('stop');
    h.events.push(`stop:${op}`);
    if (h.stop.success) { h.app = false; h.sidecar = false; }
    return h.stop;
  },
  startFleetDbSidecar: async () => {
    crash('db-up');
    h.dbUpCalls++;
    h.events.push('db-up');
    if (h.dbUp.success) h.sidecar = true;
    return h.dbUp;
  },
}));

vi.mock('../../src/instance/dbLogin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/dbLogin')>()),
  sidecarRunning: async () => h.sidecar,
  ensureManagerDbRole: async () => { h.events.push('ensure'); return h.ensure; },
  readBotLogin: async () => (h.readFail ? { ok: false, cls: 'other', error: h.readFail } : { ok: true, login: { ...h.db } }),
  readWriteFence: async () => { h.events.push('read-fence'); return typeof h.ro === 'function' ? h.ro() : h.ro; },
  blockBotLogin: async () => {
    crash('block');
    h.events.push('block');
    if (h.block.ok) h.db.canLogin = h.readOpenAfterBlock ? true : false;
    return h.block;
  },
  endBotSessions: async () => {
    crash('end-sessions');
    h.events.push('end-sessions');
    if (h.end.ok) h.db.sessions = 0;
    return h.end;
  },
  openBotLogin: async () => {
    crash('open');
    h.events.push('open');
    if (h.open.ok) h.db.canLogin = true;
    return h.open;
  },
}));

// NM148: a Maintenance that cannot reach the database asks docker why; nm103-off covers the answers.
vi.mock('../../src/instance/setAside', () => ({ noStartCause: async () => null }));
vi.mock('../../src/instance/appHookClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async (_inst: any, action: string, method: string, body: any, timeout: number) => {
    crash('hook');
    h.events.push(`hook:${body.state}`);
    h.hookBodies.push({ action, method, body, timeout });
    return h.hook(body);
  },
}));

import { runMaintenanceOrder, orderMaintenance, resetMaintenanceState, MAINTENANCE_TIMING } from '../../src/instance/maintenance';

const SMDB = 'https://github.com/x/fully-modular-discord-bot';
const fleetDb = { containerName: 'b1-fleet-postgres', user: 'smdb', db: 'smdb', volume: 'v' };
const settled = (state: string, over: Record<string, unknown> = {}) => ({ state, message: 'old', orderedAt: '2026-10-01T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'blocked', savedByBot: state === 'running' ? 'running' : 'maintenance', ...over });

type Kind = 'database' | 'copy' | 'external' | 'json' | 'none';
function setup(kind: Kind, maintenance?: any): void {
  const base: any = { id: 'b1', displayName: 'B1', sourceUrl: SMDB, envVars: {}, createdAt: '2026-10-01T00:00:00.000Z', status: 'running' };
  let vars: Record<string, string> = { DATA_BACKEND: 'postgres' };
  if (kind === 'database') base.fleetDb = { ...fleetDb };
  if (kind === 'copy') { base.fleetDbReplica = { containerName: 'b1-replica' }; vars = { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: 'postgresql://u:p@main.example.test:15432/smdb' }; }
  if (kind === 'external') vars = { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: 'postgresql://u:p@db.elsewhere.test:5432/smdb' };
  if (kind === 'json') vars = {};
  if (kind === 'none') { base.sourceUrl = 'https://github.com/x/plain-bot'; vars = {}; }
  if (maintenance) base.maintenance = maintenance;
  h.inst = base;
  h.env = { vars, undecryptable: [], encrypted: [], corrupt: false };
}

const HOOK = (restarting?: unknown) => () => ({ ok: true, status: 200, body: restarting === undefined ? { success: true, state: 'running' } : { success: true, state: 'running', restarting } });
const NOTICE = { file: 'old.dump', text: 'Restore of old.dump has not finished: ...' };
const R13 = 'A restore of old.dump has not finished cleanly (its notice is on the Database screen), so Running was refused and nothing was changed; restore a dump again, or dismiss the notice to choose Running anyway';

const H_TRUE = ' It restarts itself once it has saved what it holds (a change the database refuses for its content is dropped at that restart), then loads its data again.';
const RESTORE_OWNER = 'restore:1793181600000';
const RESEED_OWNER = 'reseed:1793181600000';
const R13_FENCE = "The bot's database is READ-ONLY under a write fence of a restore (started 2026-10-28 10:00 UTC), so Running was refused and nothing was changed; with the bot in Maintenance or Off, run a restore again to lift the fence";
const R13_RESEED = "The bot's database is READ-ONLY under a write fence of a re-seed (started 2026-10-28 10:00 UTC), so Running was refused and nothing was changed; rejoining as a copy again takes it over and deletes this database once its dump is taken; to keep its data as it is, lift it by hand from inside the database container (the fence's pg_hba lines, while they stand, refuse every TCP login except a copy's replication; its read-only layer refuses writes until a session sets READ WRITE): open psql as dbm_admin over the local socket (docker exec -it <database container> psql -U dbm_admin -d postgres) and run SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE, ALTER SYSTEM RESET default_transaction_read_only and SELECT pg_reload_conf(); then, as root in the container (docker exec -u root <database container> sh), remove the lines ending in # smdb-write-fence from /var/lib/postgresql/data/pg_hba.conf and the file /var/lib/postgresql/data/smdb-fence-owner, and run SELECT pg_reload_conf() in psql again; these commands need the database container running, so start the database first when it is stopped; a restore of a dump with the bot in Maintenance or Off also lifts the fence when it ends, but replaces the data with the dump's";
const R13_NO_OWNER = "The bot's database is READ-ONLY, and this manager cannot tell which step left it so. Running was refused and nothing was changed";
const R13_RESTART = "The bot's database is READ-ONLY, and this manager cannot tell which step left it so. Running was refused and nothing was changed; its read-only setting is not saved in the database's configuration, so a Start or a Restart of the bot clears it";
const FENCE_RUNNING = "Running is not confirmed: the bot's login could not be restored, because its database is READ-ONLY and this manager cannot tell which step left it so. Choose Running again once the database is writable.";
const FENCE_RUNNING_RESEED = "Running is not confirmed: the bot's database is READ-ONLY under a write fence of a re-seed (started 2026-10-28 10:00 UTC), so its login could not be restored. To keep its data as it is, lift it by hand from inside the database container (the fence's pg_hba lines, while they stand, refuse every TCP login except a copy's replication; its read-only layer refuses writes until a session sets READ WRITE): open psql as dbm_admin over the local socket (docker exec -it <database container> psql -U dbm_admin -d postgres) and run SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE, ALTER SYSTEM RESET default_transaction_read_only and SELECT pg_reload_conf(); then, as root in the container (docker exec -u root <database container> sh), remove the lines ending in # smdb-write-fence from /var/lib/postgresql/data/pg_hba.conf and the file /var/lib/postgresql/data/smdb-fence-owner, and run SELECT pg_reload_conf() in psql again; these commands need the database container running, so start the database first when it is stopped; a restore of a dump with the bot in Maintenance or Off also lifts the fence when it ends, but replaces the data with the dump's, then choose Running.";
const H_FALSE = ' It answered that it does not restart (it was not in maintenance by its own record, or no bot process runs). If a restore ran while it was in maintenance, restart the bot so it loads the restored data.';
const H_NULL = " Whether it restarts is not confirmed (it answered that it can't confirm, or did not say). If a restore ran while it was in maintenance, restart the bot so it loads the restored data.";
const RUN_OK = 'The bot is running normally: its database login is restored, and it took the order to leave maintenance.';
const RUN_STARTED = 'The bot is running normally: it started, its database login is restored, and it took the order to leave maintenance.';

beforeEach(() => {
  resetMaintenanceState();
  MAINTENANCE_TIMING.hookWaitMs = 30;
  MAINTENANCE_TIMING.hookWaitPauseMs = 1;
  MAINTENANCE_TIMING.hookWaitTryMs = 10;
  h.lock = null; h.hold = false; h.deleteLane = false; h.app = true; h.appAfterStart = true; h.sidecar = true;
  h.db = { inRecovery: false, canLogin: false, sessions: 0 }; h.readFail = null; h.readOpenAfterBlock = false;
  h.dbUp = { success: true }; h.dbUpCalls = 0; h.ensure = { ok: true }; h.block = { ok: true }; h.end = { ok: true }; h.open = { ok: true };
  h.hook = HOOK(true); h.hookBodies = []; h.start = { success: true }; h.stop = { success: true };
  h.events = []; h.writes = []; h.failWrite = () => null; h.crashAt = null; h.ro = { ok: true, on: false };
  setup('database', settled('maintenance'));
});

const order = (to: string) => runMaintenanceOrder('b1', to as any, '');
const admit = async (to: string): Promise<{ admission: any; result: any }> => {
  let result: any = null;
  let done: () => void = () => {};
  const finished = new Promise<void>(r => { done = r; });
  const admission = await orderMaintenance('b1', to as any, '', r => { result = r; done(); });
  if (admission.accepted) await finished;
  return { admission, result };
};

const R13_DECOM = "The bot's database is READ-ONLY under a write fence of a decommission (started 2026-10-28 10:00 UTC), so Running was refused and nothing was changed; running the decommission again takes it over and deletes this database once its dump is taken; to keep its data as it is, lift it by hand from inside the database container (the fence's pg_hba lines, while they stand, refuse every TCP login except a copy's replication; its read-only layer refuses writes until a session sets READ WRITE): open psql as dbm_admin over the local socket (docker exec -it <database container> psql -U dbm_admin -d postgres) and run SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE, ALTER SYSTEM RESET default_transaction_read_only and SELECT pg_reload_conf(); then, as root in the container (docker exec -u root <database container> sh), remove the lines ending in # smdb-write-fence from /var/lib/postgresql/data/pg_hba.conf and the file /var/lib/postgresql/data/smdb-fence-owner, and run SELECT pg_reload_conf() in psql again; these commands need the database container running, so start the database first when it is stopped; a restore of a dump with the bot in Maintenance or Off also lifts the fence when it ends, but replaces the data with the dump's";

describe('NM4 L5 survivors in maintenance.ts (writer a)', () => {
  it('a Running refusal under a decommission fence names the decommission remedy', async () => {
    h.ro = { ok: true, on: true, owner: 'decommission:1793181600000', persisted: true };
    expect((await admit('running')).admission).toEqual({ accepted: false, status: 409, error: R13_DECOM });
  });

  it('a confirmed Running answer with no body reads as an unconfirmed restart', async () => {
    h.hook = () => ({ ok: true, status: 200 });
    expect(await order('running')).toEqual({ settled: true, text: RUN_OK + H_NULL });
  });

  it('a retry of an unsettled Running record does not read the read-only layer', async () => {
    setup('database', { ...settled('running'), settled: false, hook: 'unconfirmed', login: 'unconfirmed' });
    h.ro = { ok: true, on: true, owner: RESTORE_OWNER, persisted: true };
    const r = await runMaintenanceOrder('b1', 'running', '', { retry: true });
    expect(h.events).not.toContain('read-fence');
    expect(r.text).not.toBe(R13_FENCE);
  });

  it('a block refused by a write fence names the fence', async () => {
    setup('database', settled('running'));
    h.db = { inRecovery: false, canLogin: true, sessions: 1 };
    h.block = { ok: false, cls: 'write-fence', error: 'ERROR:  cannot execute ALTER ROLE in a read-only transaction' };
    const r = await order('maintenance');
    expect(r.text).toContain('the database is READ-ONLY under a write fence');
    expect(r.text).not.toContain('could not be blocked');
  });

  it('an open that succeeds reads the read-only layer only at admission', async () => {
    await order('running');
    expect(h.events.filter(e => e === 'read-fence')).toEqual(['read-fence']);
  });

  it('an open that fails for another reason does not read the read-only layer again', async () => {
    h.open = { ok: false, cls: 'other', error: 'docker did not answer' };
    await order('running');
    expect(h.events.filter(e => e === 'read-fence')).toEqual(['read-fence']);
  });
});
