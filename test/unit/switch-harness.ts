// The collaborators of fleetSwitch and fleetMove, faked for the nm5 files: each mock factory below wraps the real
// module and answers from `h`, which a test sets per row. The registry is real (a temp DATA_DIR the file sets up);
// psql scripts go through switch-fake's spawn.
import * as fs from 'fs';
import * as path from 'path';
import { COPY_PEM, FIXTURE_PEM, fakeJoin, fakeJoinRecord } from './join-fake';
import { fake, freshDb, resetFake, switchSpawn } from './switch-fake';

type Login = { inRecovery: boolean; canLogin: boolean | null; sessions: number };
type Peer = import('../../src/instance/fleetJoin').PeerProbe;

export const h = ((globalThis as { __switchH?: Harness }).__switchH ??= freshHarness());

type CopyFacts = { ok: true; facts: { inRecovery: boolean; streaming: boolean; systemId: string; timeline: number; lsn: bigint } } | { ok: false; reason: string };

export interface Harness {
  events: string[];
  login: Login | { fail: string } | Login[];
  fence: { ok: true; on: false } | { ok: true; on: true; owner: string | null; persisted: boolean | null } | { ok: false; cls: 'other'; error: string };
  sidecar: Record<string, boolean | null>;
  proof: { ok: true; state: 'maintenance' | 'off'; enforcement: 'database'; botConfirmed: boolean; held?: { state: string; guilds?: number; files?: number } } | { ok: false; error: string };
  order: { settled: boolean; text: string };
  app: boolean | null;
  stop: { success: boolean; error?: string };
  dbStop: { success: boolean; error?: string };
  /** ran: the container came up although the start failed (the database was not ready in time). */
  dbStart: { success: boolean; error?: string; ran?: boolean };
  start: { success: boolean; error?: string };
  startOpts?: { step?: boolean };
  memoryNotice: string | null;
  cert: { ok: true; pem: string } | { ok: false; kind: 'unreachable' | 'fingerprint'; reason: string; text: string };
  peer: (host: string, port: number) => Peer;
  /** fleetJoin.ensureClientImage: why the client image could not be pulled (null: present). */
  pull: string | null;
  copyFacts: CopyFacts | CopyFacts[];
  /** Why a stopped copy of a half state did not start; null when it runs. */
  owedCopy: string | null;
  adopt: { success: boolean; error?: string; alone?: boolean; flipped?: boolean } | null;
  reseed: { success: boolean; error?: string; started?: boolean; needsConfirm?: boolean; confirmVolume?: string };
  hook: (action: string, body: unknown) => { ok: boolean; status?: number; unknown?: boolean; error?: string; body?: unknown };
  /** GET switch-notice: the newest switch notice as the bot's managed route answers it. Counted in noticeReads, not in hookCalls. */
  notice: () => { ok: boolean; status?: number; unknown?: boolean; error?: string; body?: unknown };
  noticeReads: number;
  dump: { success: boolean; file?: string; error?: string };
  /** fleetBackup.readArchiveCounts: what the count of an uploaded file answers. */
  archiveCounts: { ok: true; counts: Record<string, number> } | { ok: false; error: string };
  notified: Array<{ text: string; key?: string }>;
  hookCalls: Array<{ action: string; body: unknown }>;
  /** The rebuilds that started: confirm is there only when the call carried a yes; the tick's `held` is left out of opts. */
  reseedCalls: Array<{ code: string; opts: unknown; confirm?: true }>;
  /** Runs in the re-seed before it asks the tick's `held`, as its own reads of the main do. */
  onReseed: (() => void) | null;
  adoptCalls: Array<{ opts: unknown }>;
  failSwitchWrite: string | null;
  failTakeoverWrite: string | null;
  endSessions: { ok: true } | { ok: false; cls: 'other'; error: string; left?: number };
  /** Lets a row apply what the mocked order would have written. */
  onOrder: ((to: string) => void) | null;
  notifyOutcome: Record<string, unknown> | 'real';
  block: { ok: true } | { ok: false; cls: 'other'; error: string };
  open: { ok: true } | { ok: false; cls: 'other'; error: string };
  /** fleetJoin.registerAddress: the calls, and the error it answers (null: registered). */
  registerCalls: Array<{ host: string; port: number; row: unknown }>;
  /** fleetJoin.ensureCopyLogin: what the mint on another database answers, or the failure. */
  mint: { kind: 'created' | 'exists' } | { kind: 'login-refused' | 'failed'; reason: string } | { error: string };
  register: string | null;
  /** The app's companionDb mode (null: none, so postgresBackend is always true). */
  capsMode: { key: string; value: string } | null;
}

export function freshHarness(): Harness {
  return {
    events: [], login: { inRecovery: false, canLogin: false, sessions: 0 }, fence: { ok: true, on: false }, sidecar: {},
    proof: { ok: true, state: 'maintenance', enforcement: 'database', botConfirmed: true, held: { state: 'yes' } },
    order: { settled: true, text: 'The bot is running normally: its database login is restored, and it took the order to leave maintenance.' },
    app: true, stop: { success: true }, dbStop: { success: true }, dbStart: { success: true }, start: { success: true }, memoryNotice: null,
    cert: { ok: true, pem: FIXTURE_PEM },
    peer: () => ({ kind: 'unreachable', reason: 'connection refused' }),
    pull: null,
    copyFacts: { ok: true, facts: { inRecovery: true, streaming: false, systemId: '7001', timeline: 1, lsn: 1n } },
    owedCopy: null,
    adopt: null, reseed: { success: true, started: true },
    hook: () => ({ ok: true, status: 200 }), notice: () => ({ ok: true, status: 200, body: { success: true, notice: null } }), noticeReads: 0, dump: { success: true, file: 'pre-x-2026-10-28T12-00-00-000Z.dump' },
    archiveCounts: { ok: true, counts: { 'public.t': 2, 'smdb_data.meta': 1 } },
    notified: [], hookCalls: [], reseedCalls: [], onReseed: null, adoptCalls: [], failSwitchWrite: null, failTakeoverWrite: null, endSessions: { ok: true }, onOrder: null,
    notifyOutcome: { dm: 'sent', posted: true, place: 'dm' },
    block: { ok: true }, open: { ok: true }, mint: { kind: 'exists' }, registerCalls: [], register: null, capsMode: null,
  };
}

export function resetHarness(over: Partial<Harness> = {}): void {
  Object.assign(h, freshHarness(), over);
  resetFake();
  fake.onEvent = e => h.events.push(e);
}

export const MAIN = { containerName: 'a-pg', user: 'app', db: 'app', volume: 'a-pgdata', password: 'apppass', replication: { role: 'replicator', password: 'replpass', hostPort: 5433, publicHost: 'main.example', certHost: 'main.example' } };
export const COPY = {
  containerName: 'c-pg', volume: 'c-replica', user: 'app', db: 'app', slot: 'slot_c', primaryHost: 'main.invalid', primaryPort: 15432,
  publicHost: 'copy.example', hostPort: 5434, certHost: 'copy.example', seededAt: 1,
};
export const RUNNING = { state: 'running', message: '', orderedAt: '2026-10-28T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'open', savedByBot: 'running' };
export const SETTLED = { state: 'maintenance', message: 'Back soon', orderedAt: '2026-10-28T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'blocked', savedByBot: 'maintenance', held: { state: 'yes' } };

export function registryFile(): string {
  return path.join(process.env.DATA_DIR!, 'instances.json');
}

/** Writes the registry: a main 'a' and a copy 'c' unless the row gives its own records. */
export function writeRegistry(instances: Record<string, Record<string, unknown>>): void {
  const all: Record<string, unknown> = {};
  for (const [id, over] of Object.entries(instances)) {
    all[id] = { id, sanitizedName: id, displayName: id.toUpperCase(), status: 'running', sourceUrl: 'https://example.invalid/fake/app', containerIds: [], createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', ...over };
  }
  fs.mkdirSync(process.env.DATA_DIR!, { recursive: true });
  fs.writeFileSync(registryFile(), JSON.stringify({ instances: all }, null, 2));
}

export function stored(id: string): any {
  return JSON.parse(fs.readFileSync(registryFile(), 'utf-8')).instances[id];
}

export function setMaintenance(id: string, record: Record<string, unknown>): void {
  const all = JSON.parse(fs.readFileSync(registryFile(), 'utf-8'));
  all.instances[id].maintenance = record;
  fs.writeFileSync(registryFile(), JSON.stringify(all, null, 2));
}

export function mainFixture(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { status: 'stopped', fleetDb: { ...MAIN }, maintenance: { ...SETTLED }, fleetLogin: { password: 'ownpass' }, ...over };
}

export function copyFixture(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { fleetDbReplica: { ...COPY }, fleetJoin: fakeJoinRecord(), maintenance: { ...SETTLED }, ...over };
}

export { fake, freshDb, COPY_PEM, FIXTURE_PEM, fakeJoin };

// ─── Mock factories ───

export function childProcessMock(real: typeof import('child_process')): Record<string, unknown> {
  const spawn = (cmd: string, args: string[], opts?: any) => switchSpawn(cmd, args, opts);
  const execFile = (_cmd: string, _args: string[], optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (e: Error | null, o: string, s: string) => void;
    setTimeout(() => cb?.(null, '', ''), 0);
    return { on: () => undefined } as any;
  };
  const exec = (_cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    done?.(null, { stdout: '', stderr: '' });
  };
  return { ...real, spawn, execFile, exec, default: { ...real, spawn, execFile, exec } };
}

export function dbLoginMock(real: typeof import('../../src/instance/dbLogin')): Record<string, unknown> {
  let reads = 0;
  return {
    ...real,
    readBotLogin: async () => {
      const l = h.login;
      if ('fail' in l) return { ok: false, cls: 'other', error: l.fail };
      if (Array.isArray(l)) return { ok: true, login: l[Math.min(reads++, l.length - 1)] };
      return { ok: true, login: l };
    },
    readWriteFence: async () => { h.events.push('fence-read'); return h.fence; },
    sidecarRunning: async (c: string) => (c in h.sidecar ? h.sidecar[c] : true),
    blockBotLogin: async () => { h.events.push('block'); return h.block; },
    openBotLogin: async () => { h.events.push('open'); return h.open; },
    endBotSessions: async () => { h.events.push('end-sessions'); return h.endSessions; },
    ensureManagerDbRole: async () => ({ ok: true }),
  };
}

export function maintenanceMock(real: typeof import('../../src/instance/maintenance')): Record<string, unknown> {
  return {
    ...real,
    requireMaintenance: async () => { h.events.push('require-maintenance'); return h.proof; },
    /** Without onOrder, a settled Running is recorded as the real order records it. */
    runMaintenanceOrder: async (id: string, to: string) => {
      h.events.push(`order:${to}`);
      if (h.onOrder) h.onOrder(to);
      else if (to === 'running' && h.order.settled) setMaintenance(id, RUNNING);
      return h.order;
    },
  };
}

export function containerManagerMock(real: typeof import('../../src/docker/containerManager')): Record<string, unknown> {
  return {
    ...real,
    stopBotInOp: async (_id: string, op: string) => { h.events.push(`stop-bot:${op}`); return h.stop; },
    startFleetDbSidecar: async (_id: string, opts: any = {}) => { h.events.push(`db-start${opts.handedOver ? ':override' : ''}`); const c = real.getBot(_id)?.fleetDb?.containerName; if (c && (h.dbStart.success || h.dbStart.ran)) h.sidecar[c] = true; return h.dbStart; },
    stopFleetDbSidecar: async () => { h.events.push('db-stop'); if (h.dbStop.success) h.sidecar['a-pg'] = false; return h.dbStop; },
    // The real read resolves the bot's name in the registry unless the caller gives it, and throws when that does not read.
    appContainerRunning: async (_id: string, name?: string) => {
      const unread = name === undefined ? real.registryFault() : null;
      if (unread) throw new Error(unread);
      return h.app;
    },
    startBot: async (_id: string, opts?: { step?: boolean }) => { h.events.push('start-bot'); h.startOpts = opts; return h.start; },
    updateInstanceFleetDbSwitch: (id: string, patch: any) => {
      if (h.failSwitchWrite) throw new Error(h.failSwitchWrite);
      return real.updateInstanceFleetDbSwitch(id, patch);
    },
    updateInstanceFleetDbReplicaTakeover: (id: string, t: any) => {
      if (h.failTakeoverWrite) throw new Error(h.failTakeoverWrite);
      return real.updateInstanceFleetDbReplicaTakeover(id, t);
    },
    broadcastBotUpdated: () => undefined,
    // No row writes a compose: the bots of these files are installed.
    deployedComposeExists: () => true,
  };
}

export function fleetBackupMock(real: typeof import('../../src/instance/fleetBackup')): Record<string, unknown> {
  return {
    ...real,
    shownRestoreNoticeFile: (id: string) => h.memoryNotice ?? real.shownRestoreNoticeFile(id),
    readArchiveCounts: async (container: string) => { h.events.push(`count-file:${container}`); return h.archiveCounts; },
    runFleetDump: async (_inst: unknown, prefix: string) => {
      h.events.push(`dump:${prefix}`);
      if (!h.dump.success) return h.dump;
      return { success: true, file: `${prefix}2026-10-28T12-00-00-000Z.dump` };
    },
  };
}

export function fleetJoinMock(real: typeof import('../../src/instance/fleetJoin')): Record<string, unknown> {
  return {
    ...real,
    mainCertificate: async () => h.cert,
    ensureClientImage: async () => h.pull,
    ensureCopyLogin: async (_inst: unknown, code: { host: string; port: number; db: string; repl: { user: string } }) => {
      h.events.push(`mint:${code.host}:${code.repl.user}`);
      if ('error' in h.mint) return { ok: false, error: h.mint.error };
      return { ok: true, login: { user: 'smdb_copy_a', password: 'ownpass', host: code.host, port: code.port, db: code.db }, minted: h.mint };
    },
    peerProbe: async (_inst: unknown, code: { host: string; port: number }, _pem: string, _suffix?: string, pushId?: string) => { h.events.push(`probe:${code.host}${pushId ? `:${pushId}` : ''}`); return h.peer(code.host, code.port); },
    readCopyFacts: async () => (Array.isArray(h.copyFacts) ? (h.copyFacts.length > 1 ? h.copyFacts.shift() : h.copyFacts[0]) : h.copyFacts),
    ensureProbeCert: () => '/host/probe.crt',
    startOwedCopy: async () => h.owedCopy,
    readCopyFactsWhenUp: async () => (Array.isArray(h.copyFacts) ? h.copyFacts[0] : h.copyFacts),
    readCopyCert: async () => COPY_PEM,
    registerAddress: async (_inst: unknown, code: { host: string; port: number }, _pem: string, row: unknown) => {
      h.registerCalls.push({ host: code.host, port: code.port, row });
      h.events.push(`register:${code.host}`);
      return h.register;
    },
  };
}

export function fleetReplicaMock(real: typeof import('../../src/instance/fleetReplica')): Record<string, unknown> {
  return {
    ...real,
    adoptPromotedReplica: async (inst: { id: string }, opts: any = {}) => {
      h.adoptCalls.push({ opts });
      h.events.push('adopt');
      if (h.adopt) return h.adopt;
      const cm = await import('../../src/docker/containerManager');
      // A copy with an address runs Enable after the flip, which records replication (D58 reads it).
      const repl = opts.alone ? undefined : { role: 'replicator', password: 'replpass', hostPort: 5434, publicHost: 'copy.example', certHost: 'copy.example' };
      const r = cm.adoptFleetDbReplicaAsPrimary(inst.id, repl as any, opts.restoreNotice, opts.formerMain);
      return r.success ? { success: true, restartRequired: true, flipped: true, ...(opts.alone ? { alone: true } : {}) } : r;
    },
    reseedStalePrimary: (_inst: unknown, code: string, _h?: string, _p?: number, confirm?: boolean, { held, ...opts }: { held?: () => string | null } = {}) => {
      h.onReseed?.();
      const why = held?.();
      if (why) return { success: false, error: why };
      h.reseedCalls.push({ code, opts, ...(confirm ? { confirm: true as const } : {}) });
      h.events.push('reseed');
      return h.reseed;
    },
  };
}

export function appHookMock(real: typeof import('../../src/instance/appHookClient')): Record<string, unknown> {
  return {
    ...real,
    capabilityRefusal: () => null,
    callAppHook: async (_inst: unknown, action: string, method: string, body: unknown) => {
      if (action === 'switch-notice' && method === 'GET') { h.noticeReads += 1; h.events.push('notice-read'); return h.notice(); }
      h.hookCalls.push({ action, body });
      h.events.push(`hook:${action}`);
      return h.hook(action, body);
    },
  };
}

export function backupCheckMock(real: typeof import('../../src/instance/backupCheck')): Record<string, unknown> {
  return {
    ...real,
    notifyOwner: async (_inst: unknown, text: string, key?: string) => { h.notified.push({ text, ...(key ? { key } : {}) }); return h.notifyOutcome === 'real' ? real.notifyOwner(_inst as any, text, key as string) : h.notifyOutcome; },
  };
}

export const ENV = { DATABASE_URL: 'postgresql://app:apppass@a-pg:5432/app?sslmode=no-verify', DATA_BACKEND: 'postgres' };

export function envMock(real: typeof import('../../src/env/manager')): Record<string, unknown> {
  return {
    ...real,
    getEnvVarsWithStatus: () => ({ vars: { ...ENV }, corrupt: false, undecryptable: [] }),
    getEnvVars: () => ({ ...ENV }),
  };
}

export function capsMock(real: typeof import('../../src/config/appCapabilities')): Record<string, unknown> {
  return {
    ...real,
    findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL', ...(h.capsMode ? { mode: h.capsMode } : {}) }, user: 'app', database: 'app' }, hooks: { port: 3000, basePath: '/hooks' } }),
  };
}

/** The psql scripts sent to one container, in order. */
export function scripts(container: string): string[] {
  return fake.calls.filter(c => c.args[0] === 'exec' && c.args.includes(container)).map(c => c.input);
}

export function seedDbs(): void {
  fake.dbs['a-pg'] = freshDb({ slots: { slot_c: { active: true, state: 'streaming', replay: '0/5000000' } }, addresses: [{ host: 'copy.example', port: 5434, slot: 'slot_c', machine: 'copy.example', cert: COPY_PEM }] });
  fake.dbs['c-pg'] = freshDb({ recovery: true });
}

export { fakeJoinRecord };
