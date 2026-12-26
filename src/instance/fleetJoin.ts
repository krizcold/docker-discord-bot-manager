/**
 * The joining side of a join code: checks the main's certificate against the code's fingerprint, reads the main's
 * identity and its address list, writes the certificate files the bot reads, and keeps the bot's DATA_BACKEND_URL
 * as the list of every database address.
 */
import { execFile } from 'child_process';
import { startProcess, execFileGuarded } from '../docker/processStart';
import { keepOutput } from '../docker/childOutput';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as tls from 'tls';
import * as crypto from 'crypto';
import * as containerManager from '../docker/containerManager';
import * as envManager from '../env/manager';
import * as dbLogin from './dbLogin';
import { getBotDir } from '../git/repoManager';
import { findAppCapabilities } from '../config/appCapabilities';
import { dataPlace } from './dataPlace';
import { callAppHook } from './appHookClient';
import { redactSecrets, scramSha256Verifier } from '../config/secretText';
import {
  addressList, CERT_PEM_RE, certFingerprint, decodeJoinCode, formatBackendUrlList, fp16, HOST_RE, isJoinCode,
  JoinCode, JoinLogin, lsnToBigInt, machineText, sqlLiteral,
} from '../config/joinCode';
import { FleetJoinRecord, InstanceConfig, JoinAddress } from '../types';
import { COPY_LOGIN_RE, copyLogin, GEN_READ_SQL, GenRow, joinOwed, loginOfSlot, machineNameOf, parseGenRow, parsePushFacts, PUSH_FACTS_SQL, pushOpenOf, RECEIVE_MARK_LINE_SQL } from './switchSql';

const PGDATA = '/var/lib/postgresql/data';
export const CERT_TIMEOUT_MS = 10_000;
const CLIENT_TIMEOUT_MS = 60_000;
const READ_TIMEOUT_MS = 30_000;
const COPY_TIMEOUT_MS = 120_000;
const PULL_TIMEOUT_MS = 10 * 60 * 1000;
export const REFRESH_EVERY_MS = 60 * 60 * 1000;

export interface PrimaryLogin {
  user: string;
  password: string;
  host: string;
  port: number;
  db: string;
}

export const NO_OWN_LOGIN = "this machine's own login to the main is not stored; press Re-seed (or Join, on a machine without a copy) to get a new one; if the main still has this machine's earlier login, the answer names it";

/** This machine's own login to the database the code names; null when no password is stored. */
export function copyLoginOf(instance: InstanceConfig, code: JoinCode): PrimaryLogin | null {
  const password = instance.fleetLogin?.password;
  if (typeof password !== 'string' || password === '') return null;
  return { user: copyLogin(instance.id), password, host: code.host, port: code.port, db: code.db };
}

export function seedDsnFor(dsn: PrimaryLogin): string {
  return `postgresql://${encodeURIComponent(dsn.user)}@${dsn.host}:${dsn.port}/${dsn.db}?sslmode=verify-full&sslrootcert=/primary-ca.crt&require_auth=scram-sha-256&options=${encodeURIComponent(dbLogin.COPY_SESSION_OPTIONS)}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function dockerRm(name: string): Promise<void> {
  return new Promise(resolve => execFileGuarded('docker', ['rm', '-f', name], { timeout: READ_TIMEOUT_MS }, () => resolve()));
}

/**
 * A libpq client run against the primary in a throwaway container. The password reaches it as PGPASSWORD from the
 * docker CLI's own environment (`-e NAME` with no value), so it is in no command line on either side. On timeout
 * the container is removed by name: a signal to the CLI is proxied to the client as PID 1, which drops it, and the
 * container runs daemon-side. `opts.env` values reach the client the same way; `opts.stdin` is written to its stdin.
 */
export type ClientResult = { ok: boolean; stdout: string; stderr: string; timedOut?: true };

export function runPrimaryClient(name: string, dsn: Pick<PrimaryLogin, 'password'>, mounts: string[], entrypoint: string, args: string[], timeoutMs: number, opts: { env?: Record<string, string>; stdin?: string } = {}): Promise<ClientResult> {
  return new Promise(resolve => {
    const extra = opts.env ?? {};
    const started = startProcess('docker', ['run', '--rm', ...(opts.stdin !== undefined ? ['-i'] : []), '--name', name, '-e', 'PGPASSWORD',
      ...Object.keys(extra).flatMap(k => ['-e', k]),
      ...mounts.flatMap(m => ['-v', m]),
      '--entrypoint', entrypoint, 'postgres:16-alpine', ...args], { env: { ...process.env, ...extra, PGPASSWORD: dsn.password } });
    if (!started.child) {
      resolve({ ok: false, stdout: '', stderr: `docker run could not start (${started.reason})` });
      return;
    }
    const child = started.child;
    const out = keepOutput(child);
    let done = false;
    let timedOut = false;
    const finish = (r: ClientResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(timedOut ? { ...r, timedOut: true } : r);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        execFile('docker', ['rm', '-f', name], () => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
      } catch { /* the rm could not start; the close or error ends the wait */ }
    }, timeoutMs);
    child.on('error', () => finish({ ok: false, stdout: out.stdout, stderr: out.stderr || 'docker run failed' }));
    child.on('close', code => finish({ ok: code === 0, stdout: out.stdout, stderr: redactSecrets(out.stderr, [dsn.password, ...Object.values(extra)]) }));
    if (opts.stdin !== undefined) {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(opts.stdin);
    }
  });
}

function pemOf(raw: Buffer): string {
  const b64 = raw.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

/**
 * The main's certificate as its TLS handshake shows it: Postgres's SSLRequest, one answer byte, then TLS on the same
 * socket. Trust is not checked here; the caller compares the fingerprint with the join code's.
 */
export function fetchMainCertificate(host: string, port: number, timeoutMs = CERT_TIMEOUT_MS): Promise<{ ok: true; pem: string; fp: string } | { ok: false; reason: string }> {
  return new Promise(resolve => {
    let done = false;
    let socket: net.Socket | null = null;
    let secure: tls.TLSSocket | null = null;
    const finish = (r: { ok: true; pem: string; fp: string } | { ok: false; reason: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      secure?.destroy();
      socket?.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: `no answer within ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
    socket = net.connect({ host, port });
    socket.once('error', err => finish({ ok: false, reason: errorText(err) }));
    socket.once('close', () => finish({ ok: false, reason: 'the connection closed before TLS started' }));
    socket.once('connect', () => socket!.write(Buffer.from('0000000804d2162f', 'hex')));
    socket.once('data', (data: Buffer) => {
      if (data[0] === 0x4e) return finish({ ok: false, reason: 'the server does not offer TLS' });
      if (data[0] !== 0x53) return finish({ ok: false, reason: 'the server did not answer as Postgres' });
      socket!.removeAllListeners('close');
      socket!.removeAllListeners('error');
      socket!.on('error', () => undefined);
      secure = tls.connect({ socket: socket!, rejectUnauthorized: false, ...(net.isIP(host) ? {} : { servername: host }) });
      secure.once('error', err => finish({ ok: false, reason: errorText(err) }));
      secure.once('close', () => finish({ ok: false, reason: 'the connection closed during the TLS handshake' }));
      secure.once('secureConnect', () => {
        const cert = secure!.getPeerCertificate(true);
        if (!cert || !cert.raw) return finish({ ok: false, reason: 'the server showed no certificate' });
        finish({ ok: true, pem: pemOf(cert.raw), fp: crypto.createHash('sha256').update(cert.raw).digest('hex') });
      });
    });
  });
}

/** Where a remote main's certificate is read from; tests put a fixture here. */
export const certSource = { fetch: fetchMainCertificate };

/** The instance on this manager whose database is the main the code names, if any. */
export function sameManagerMain(code: Pick<JoinCode, 'host' | 'port'>): InstanceConfig | null {
  return containerManager.getAllBots().find(b => {
    const r = b.fleetDb?.replication;
    return !!r && r.publicHost?.toLowerCase() === code.host.toLowerCase() && r.hostPort === code.port;
  }) ?? null;
}

export function unreachableText(host: string, port: number, reason: string): string {
  return `Can't reach the main at ${host}:${port} (${reason}); nothing was changed. The main's machine must accept connections on that port. A machine that cannot open a port can be the main only when it runs alone.`;
}

export function fpMismatchText(host: string, port: number, seen: string, expected: string): string {
  return `The database at ${host}:${port} shows a certificate with fingerprint ${fp16(seen)}..., not the ${fp16(expected)}... in the join code, so the manager did not trust it; nothing was changed. Copy a new join code from the main's manager. If the main's certificate did not change, something else answers at that address.`;
}

export function loginRefusedText(host: string, port: number, reason: string): string {
  return `The main at ${host}:${port} refused this machine's login (${reason}); nothing was changed. Replication may have been disabled there, or the main's operator removed this machine's login: join again with the main's current join code.`;
}

export function joinSaveText(error: string): string {
  return `The password of this machine's own login to the main could not be saved (${error}); nothing was changed.`;
}

export function joinTakenText(host: string, port: number, login: string, reason: string): string {
  return `The main at ${host}:${port} already has a login for this machine (${login}), and it refused this manager's password for it (${reason}); nothing was changed. On the main's Database screen, remove the login ${login}, then join again.`;
}

export function joinBlockedText(host: string, port: number, login: string): string {
  return `The main at ${host}:${port} has a login for this machine (${login}), but the main blocked it: a Remove there did not finish, or the main found it streaming on another machine's slot. Nothing was changed. On the main's Database screen, remove the login ${login}, then join again.`;
}

export function joinCodeOldText(host: string, port: number, reason: string): string {
  return `The main at ${host}:${port} refused the join code's login (${reason}), and it has no login for this machine that opens with this manager's password; nothing was changed. Copy a new join code from the main's manager.`;
}

export function joinMintText(host: string, port: number, reason: string): string {
  return `The main at ${host}:${port} could not make a login for this machine (${reason}); nothing was changed.`;
}

export function inRecoveryText(host: string, port: number): string {
  return `The database at ${host}:${port} follows another database itself, so it cannot be joined; copy the join code from the manager of the machine that holds the main database.`;
}

export type CertCheck = { ok: true; pem: string } | { ok: false; kind: 'unreachable' | 'fingerprint'; reason: string; text: string };

/** J3: the main's certificate, proven by the code's fingerprint. A main on this manager is read by docker exec. */
export async function mainCertificate(code: JoinCode): Promise<CertCheck> {
  const local = sameManagerMain(code);
  let got: { ok: true; pem: string; fp: string } | { ok: false; reason: string };
  if (local?.fleetDb) {
    got = await new Promise(resolve => {
      execFileGuarded('docker', ['exec', local.fleetDb!.containerName, 'cat', `${PGDATA}/server.crt`], { timeout: READ_TIMEOUT_MS }, (err, stdout, stderr) => {
        if (err) return resolve({ ok: false, reason: (keptLines(String(stderr || '')).pop() || keptLines(String(err.message)).pop() || 'docker exec failed') });
        try {
          const pem = String(stdout);
          resolve({ ok: true, pem, fp: certFingerprint(pem) });
        } catch {
          resolve({ ok: false, reason: 'the certificate file holds no certificate' });
        }
      });
    });
  } else {
    got = await certSource.fetch(code.host, code.port);
  }
  if (!got.ok) return { ok: false, kind: 'unreachable', reason: got.reason, text: unreachableText(code.host, code.port, got.reason) };
  if (got.fp !== code.fp) return { ok: false, kind: 'fingerprint', reason: `fingerprint ${fp16(got.fp)}...`, text: fpMismatchText(code.host, code.port, got.fp, code.fp) };
  return { ok: true, pem: got.pem };
}

/** Where the manager keeps a main's certificate for its own probes, named by fingerprint. */
function probeCertPath(botId: string, fp: string): string {
  return path.join(getBotDir(botId), 'fleet-join', `${fp16(fp)}.crt`);
}

function hostProbeCertPath(botId: string, fp: string): string {
  return `${containerManager.hostBotDirFor(botId)}/fleet-join/${fp16(fp)}.crt`;
}

function writeOnce(file: string, content: string): void {
  try {
    if (fs.readFileSync(file, 'utf-8') === content) return;
  } catch { /* absent */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function ensureProbeCert(botId: string, fp: string, pem: string): string {
  writeOnce(probeCertPath(botId, fp), pem.endsWith('\n') ? pem : `${pem}\n`);
  return hostProbeCertPath(botId, fp);
}

/** J4: the client image, pulled when missing. */
export async function ensureClientImage(): Promise<string | null> {
  const present = await new Promise<boolean>(resolve => {
    execFileGuarded('docker', ['image', 'inspect', 'postgres:16-alpine'], { timeout: READ_TIMEOUT_MS }, err => resolve(!err));
  });
  if (present) return null;
  return new Promise(resolve => {
    execFileGuarded('docker', ['pull', 'postgres:16-alpine'], { timeout: PULL_TIMEOUT_MS }, (err, _o, stderr) => {
      resolve(err ? `could not pull postgres:16-alpine: ${String(stderr || err).trim().split('\n').pop()}` : null);
    });
  });
}

export type SlotState = 'absent' | 'lost' | 'kept' | 'active';

export interface MainFacts {
  systemId: string;
  timeline: number;
  lsn: bigint;
  inRecovery: boolean;
  slot: SlotState;
}

export type MainProbe = { ok: true; facts: MainFacts } | { ok: false; kind: 'login' | 'unreachable' | 'garbled' | 'nologin'; reason: string };

const keptLines = (text: string) => text.trim().split('\n').map(l => l.trim()).filter(l => l && !/(^|: )(WARNING|NOTICE): /.test(l));

function firstReason(stderr: string): string {
  const lines = keptLines(stderr);
  return (lines.find(l => /\b(FATAL|ERROR):/.test(l)) || lines[0] || 'psql failed').replace(/^psql: error: /, '');
}

/** The reason a client run failed: its time limit, naming the database it went to, or psql's first error line. */
export function clientReason(r: ClientResult, timeoutMs: number, where: Pick<PrimaryLogin, 'host' | 'port'>): string {
  if (r.timedOut) return `the database at ${where.host}:${where.port} did not answer within ${Math.round(timeoutMs / 1000)} seconds`;
  return firstReason(r.stderr);
}

export function isLoginRefusal(text: string): boolean {
  return /password authentication failed|no pg_hba\.conf entry|is not permitted to log in|role "[^"]*" does not exist/i.test(text);
}

const SLOT_NAME_RE = /^[a-z0-9_]{1,63}$/;

/** The main probe's SQL read: whether the main is in recovery, and the state of one slot. */
export function mainStateSql(slot: string): string {
  const slotSql = SLOT_NAME_RE.test(slot)
    ? `COALESCE((SELECT CASE WHEN active THEN 'active' WHEN wal_status = 'lost' THEN 'lost' ELSE 'kept' END FROM pg_catalog.pg_replication_slots WHERE slot_name = '${slot}'), 'absent')`
    : `'absent'`;
  return `SELECT pg_catalog.pg_is_in_recovery()::text || '|' || ${slotSql}`;
}

export const PEER_RECOVERY_SQL = 'SELECT pg_catalog.pg_is_in_recovery()::text';

/**
 * J5 and the watcher's main read, as this machine's login over verify-full: IDENTIFY_SYSTEM, whether the main is
 * in recovery, and the state of one slot.
 */
export async function mainProbe(instance: InstanceConfig, code: JoinCode, pem: string, slot = ''): Promise<MainProbe> {
  const login = copyLoginOf(instance, code);
  if (!login) return { ok: false, kind: 'nologin', reason: NO_OWN_LOGIN };
  const mount = `${ensureProbeCert(instance.id, code.fp, pem)}:/primary-ca.crt:ro`;
  const name = `${instance.sanitizedName}-fleet-join-probe`;
  await dockerRm(name);
  const dsn = seedDsnFor(login);
  const script = 'psql -X "$1&replication=true" -Atc IDENTIFY_SYSTEM && psql -X "$1" -v ON_ERROR_STOP=1 -Atc "$2"';
  const r = await runPrimaryClient(name, login, [mount], 'sh', ['-c', script, 'sh', dsn, mainStateSql(slot)], CLIENT_TIMEOUT_MS);
  if (!r.ok) {
    const reason = clientReason(r, CLIENT_TIMEOUT_MS, login).split(login.password).join('***');
    return { ok: false, kind: !r.timedOut && isLoginRefusal(r.stderr) ? 'login' : 'unreachable', reason };
  }
  const [ident, rest] = r.stdout.trim().split('\n').map(l => l.trim());
  const [systemId, timeline, xlogpos] = (ident || '').split('|');
  const [rec, slotState] = (rest || '').split('|');
  const lsn = lsnToBigInt(xlogpos);
  if (!/^\d+$/.test(systemId || '') || !/^\d+$/.test(timeline || '') || lsn === null || (rec !== 'true' && rec !== 'false')
    || !['absent', 'lost', 'kept', 'active'].includes(slotState)) {
    return { ok: false, kind: 'garbled', reason: 'the main gave an answer the manager does not read' };
  }
  return { ok: true, facts: { systemId, timeline: Number(timeline), lsn, inRecovery: rec === 'true', slot: slotState as SlotState } };
}

/** `receiveMark`: the database holds the mark of a push that runs or broke off in it (pushOpenOf); null: not read. Whatever its generation, it is then no main and nothing to copy from. */
export type PeerProbe =
  | { kind: 'writable' | 'in-recovery'; systemId: string; timeline: number; gen: GenRow | null; receiveMark: boolean | null; received?: boolean | null }
  | { kind: 'fenced'; systemId: string; reason: string }
  | { kind: 'unreachable'; reason: string }
  | { kind: 'login-refused'; reason: string };

const HBA_REJECT_RE = /pg_hba\.conf rejects connection|no pg_hba\.conf entry/i;

/**
 * Another database of this bot, read as this machine's login over verify-full: IDENTIFY_SYSTEM, whether it is in
 * recovery, the receive mark on `postgres`, then the finished pushes and the generation row in one session on the bot's
 * database. In that order a push that starts or finishes meanwhile shows as open, never as a main at the pushing
 * machine's generation. When IDENTIFY_SYSTEM answered and the SQL session was refused by pg_hba, the database is under a
 * write fence (its lines admit replication only). With `pushId`, `received` says whether that push finished in it
 * (null: not read).
 */
export async function peerProbe(instance: InstanceConfig, code: JoinCode, pem: string, suffix = 'peer', pushId?: string): Promise<PeerProbe> {
  const login = copyLoginOf(instance, code);
  if (!login) return { kind: 'unreachable', reason: NO_OWN_LOGIN };
  const mount = `${ensureProbeCert(instance.id, code.fp, pem)}:/primary-ca.crt:ro`;
  const name = `${instance.sanitizedName}-fleet-${suffix}-probe`;
  await dockerRm(name);
  const dsn = seedDsnFor(login);
  const script = `psql -X "$1&replication=true" -Atc IDENTIFY_SYSTEM || exit 2; psql -X "$1" -v ON_ERROR_STOP=1 -Atc "${PEER_RECOVERY_SQL}" || exit 3; `
    + 'psql -X "$3" -v ON_ERROR_STOP=1 -Atc "$4" 2>/tmp/mark.err || { if grep -q smdb_manager /tmp/mark.err; then echo 0; else echo unread; fi; }; '
    + 'psql -X "$1" -v ON_ERROR_STOP=1 -At -c "$5" -c "$2" 2>/tmp/gen.err || { if grep -q "does not exist" /tmp/gen.err; then echo "0||"; else cat /tmp/gen.err >&2; exit 4; fi; }';
  const r = await runPrimaryClient(name, login, [mount], 'sh', ['-c', script, 'sh', dsn, GEN_READ_SQL, seedDsnFor({ ...login, db: 'postgres' }), RECEIVE_MARK_LINE_SQL, PUSH_FACTS_SQL], CLIENT_TIMEOUT_MS);
  const lines = r.stdout.trim().split('\n').map(l => l.trim()).filter(Boolean);
  const [systemId, timeline] = (lines[0] || '').split('|');
  const identified = /^\d+$/.test(systemId || '') && /^\d+$/.test(timeline || '');
  if (!r.ok) {
    const reason = clientReason(r, CLIENT_TIMEOUT_MS, login).split(login.password).join('***');
    if (identified && lines.length === 1 && HBA_REJECT_RE.test(r.stderr)) return { kind: 'fenced', systemId, reason };
    if (identified || r.timedOut) return { kind: 'unreachable', reason };
    return { kind: isLoginRefusal(r.stderr) ? 'login-refused' : 'unreachable', reason };
  }
  const rec = lines[1];
  const facts = parsePushFacts(lines[3] ?? '');
  const gen = parseGenRow(lines[4] ?? '');
  if (!identified || (rec !== 'true' && rec !== 'false') || gen === undefined) {
    return { kind: 'unreachable', reason: 'the database gave an answer the manager does not read' };
  }
  const received = pushId === undefined ? {} : { received: facts ? facts.received.includes(pushId) : null };
  return { kind: rec === 'true' ? 'in-recovery' : 'writable', systemId, timeline: Number(timeline), gen, receiveMark: pushOpenOf(lines[2] ?? '', facts), ...received };
}

export function probeFailureText(code: JoinCode, p: Extract<MainProbe, { ok: false }>): string {
  if (p.kind === 'nologin') return `${p.reason.charAt(0).toUpperCase()}${p.reason.slice(1)}.`;
  return p.kind === 'login' ? loginRefusedText(code.host, code.port, p.reason) : unreachableText(code.host, code.port, p.reason);
}

export const ADDRESS_READ_SQL = `SELECT COALESCE(pg_catalog.json_agg(pg_catalog.json_build_object('host', a.host, 'port', a.port, 'slot', a.slot, 'cert', a.cert,
  'machine', a.machine) ORDER BY a.host, a.port), '[]')
FROM smdb_manager.addresses a
WHERE a.slot IS NULL
   OR (a.slot ~ '^fleet_standby_[0-9a-f]{32}$'
       AND EXISTS (SELECT 1 FROM pg_catalog.pg_replication_slots s WHERE s.slot_name = a.slot)
       AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_auth_members m ON m.member = r.oid
                   WHERE r.rolname = 'smdb_copy_' || pg_catalog.substr(a.slot, 15) AND r.rolcanlogin
                     AND m.roleid = pg_catalog.to_regrole('smdb_copies')));`;

/** Statements on the database the code names, as this machine's login; with no stored password, NO-OWN-LOGIN and no container. */
export async function primarySql(instance: InstanceConfig, code: JoinCode, pem: string, suffix: string, sql: string, ...more: string[]): Promise<ClientResult> {
  const login = copyLoginOf(instance, code);
  if (!login) return { ok: false, stdout: '', stderr: NO_OWN_LOGIN };
  const mount = `${ensureProbeCert(instance.id, code.fp, pem)}:/primary-ca.crt:ro`;
  const name = `${instance.sanitizedName}-fleet-join-${suffix}`;
  await dockerRm(name);
  return runPrimaryClient(name, login, [mount], 'psql', ['-X', seedDsnFor(login), '-v', 'ON_ERROR_STOP=1', '-Atc', sql, ...more.flatMap(s => ['-c', s])], CLIENT_TIMEOUT_MS);
}

export function validAddress(row: unknown): JoinAddress | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  if (typeof r.host !== 'string' || !HOST_RE.test(r.host)) return null;
  if (typeof r.port !== 'number' || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535) return null;
  if (r.slot !== null && (typeof r.slot !== 'string' || !SLOT_NAME_RE.test(r.slot))) return null;
  if (typeof r.cert !== 'string' || !CERT_PEM_RE.test(r.cert.trim())) return null;
  try { certFingerprint(r.cert); } catch { return null; }
  return { host: r.host, port: r.port, slot: (r.slot as string | null) ?? null, cert: r.cert.trim(), machine: machineText(typeof r.machine === 'string' ? r.machine : '') };
}

/** A JSON list of address rows (OWN_COPIES_READ_SQL's answer), malformed rows left out; empty when it does not parse. */
export function parseAddressRows(text: string): JoinAddress[] {
  try {
    const parsed = JSON.parse(text.trim() || '[]');
    return Array.isArray(parsed) ? parsed.map(validAddress).filter((a): a is JoinAddress => a !== null) : [];
  } catch {
    return [];
  }
}

const hexText = (value: string) => `pg_catalog.convert_from(pg_catalog.decode('${Buffer.from(machineText(value), 'utf-8').toString('hex')}', 'hex'), 'UTF8')`;

/** NM68: the note of this read on the main; its commit never waits for a synchronous standby and its errors are swallowed, so the read's answer is unchanged. */
export function noteListReadSql(machine: string, bot: string): string {
  return `DO $$ BEGIN
  PERFORM pg_catalog.set_config('synchronous_commit', 'local', true);
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  BEGIN
    IF pg_catalog.to_regprocedure('smdb_manager.note_list_read(text, text)') IS NOT NULL THEN
      PERFORM smdb_manager.note_list_read(${hexText(machine)}, ${hexText(bot)});
    END IF;
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
END $$;`;
}

/** J7 and F2: the main's address list, rows with a malformed field left out, and its generation (absent when the answer holds none). */
export async function readAddresses(instance: InstanceConfig, code: JoinCode, pem: string): Promise<{ ok: true; addresses: JoinAddress[]; generation?: number } | { ok: false; reason: string }> {
  const r = await primarySql(instance, code, pem, 'list', ADDRESS_READ_SQL, GEN_READ_SQL, noteListReadSql(machineNameOf(instance), instance.displayName || ''));
  // A main that never switched has no generation table; the list was read before that error.
  const noGen = !r.ok && !r.timedOut && /relation "smdb_manager\.generation" does not exist/.test(r.stderr);
  if (!r.ok && !noGen) return { ok: false, reason: clientReason(r, CLIENT_TIMEOUT_MS, code) };
  const lines = r.stdout.trim().split('\n');
  if (lines.length > 1 && lines[lines.length - 1].trim() === 'DO') lines.pop();
  const row = noGen ? null : /^\d+\|/.test(lines[lines.length - 1]) ? parseGenRow(lines.pop() ?? '') : undefined;
  try {
    const parsed = JSON.parse(lines.join('\n').trim() || '[]');
    if (!Array.isArray(parsed)) return { ok: false, reason: 'the list is not a list' };
    return { ok: true, addresses: parsed.map(validAddress).filter((a): a is JoinAddress => a !== null), ...(row === undefined ? {} : { generation: row?.generation ?? 0 }) };
  } catch {
    return { ok: false, reason: 'the list could not be read' };
  }
}

/** A copy's own address row; the main derives its slot from the login that writes it. */
export type CopyAddress = Omit<JoinAddress, 'slot'>;

/** The write of this machine's own row through set_copy_address. */
export function addressUpsertSql(row: CopyAddress): string {
  if (!HOST_RE.test(row.host)) throw new Error(`the host ${row.host} is not a bare hostname or IPv4 address`);
  if (!Number.isInteger(row.port) || row.port < 1 || row.port > 65535) throw new Error('the port is not a port number');
  if (!CERT_PEM_RE.test(row.cert.trim())) throw new Error('the certificate is not a PEM certificate block');
  return `SELECT smdb_manager.set_copy_address(${sqlLiteral(row.host)}, ${row.port}, ${sqlLiteral(row.cert.trim())}, ${sqlLiteral(machineText(row.machine))});`;
}

export const DROP_ADDRESS_SQL = 'SELECT smdb_manager.drop_copy_address();';

export type AddressTaken = { host: string; port: number; holder: string } | { host: string; port: number; main: true };

/** set_copy_address's refusal of an address another row holds (R10); null for any other text. */
export function parseAddressTaken(stderr: string): AddressTaken | null {
  const slot = /smdb-address-taken: (\S+):(\d+) is listed with the slot (\S+)/.exec(stderr);
  if (slot) return { host: slot[1], port: Number(slot[2]), holder: loginOfSlot(slot[3]) ?? slot[3] };
  const main = /smdb-address-taken: (\S+):(\d+) is listed as the main's own address/.exec(stderr);
  return main ? { host: main[1], port: Number(main[2]), main: true } : null;
}

/** ADDR-TAKEN and ADDR-TAKEN-MAIN. */
export function addressTakenText(t: AddressTaken): string {
  if ('main' in t) {
    return `its address ${t.host}:${t.port} is listed on the main as the main's own address. If that is the main's current address, give this copy another one; otherwise the main's operator presses Enable replication there, which keeps only the main's current entry`;
  }
  return `its address ${t.host}:${t.port} is listed on the main for the machine login ${t.holder}. If no machine uses that address under that login any more, remove the login ${t.holder} on the main's Database screen; this machine then adds its address at its next hourly check`;
}

export async function registerAddress(instance: InstanceConfig, code: JoinCode, pem: string, row: CopyAddress): Promise<string | null> {
  let sql: string;
  try { sql = addressUpsertSql(row); } catch (err) { return errorText(err); }
  const r = await primarySql(instance, code, pem, 'register', sql);
  if (r.ok) return null;
  const taken = r.timedOut ? null : parseAddressTaken(r.stderr);
  return taken ? addressTakenText(taken) : clientReason(r, CLIENT_TIMEOUT_MS, code);
}

/** Takes this machine's own rows off the list of the database the code names. */
export async function deleteAddress(instance: InstanceConfig, code: JoinCode, pem: string): Promise<string | null> {
  const r = await primarySql(instance, code, pem, 'unregister', DROP_ADDRESS_SQL);
  return r.ok ? null : clientReason(r, CLIENT_TIMEOUT_MS, code);
}

/** The folder the bot reads certificate files from, in this process's path space. */
export async function certDirOf(instance: InstanceConfig): Promise<string> {
  const dataDir = await (await import('./fleetReplica')).instanceDataDir(instance);
  return path.join(dataDir, 'db-certs');
}

/** T-G-CERTS: the answer of writeCertFiles while a new-start or put-back record is open. */
export const KEPT_CERTS_TEXT = 'the certificate files were not written: Start on a new database or Put back is open on this bot, and the next refresh after it writes them';

/** J8: one file per certificate, named by fingerprint; a name's content never changes and old files stay. */
export async function writeCertFiles(instance: InstanceConfig, pems: string[]): Promise<string | null> {
  let dir = '';
  try {
    dir = await certDirOf(instance);
    // The data folder may be moving: the record is read after the await and before the first write.
    const now = containerManager.getBot(instance.id);
    if (!now && containerManager.registryFault()) return `The certificate files were not written: ${containerManager.registryFault()}`;
    if (containerManager.keptOpOpen(now)) {
      console.warn(`[FleetCopy] ${instance.displayName}: ${KEPT_CERTS_TEXT}`);
      return KEPT_CERTS_TEXT;
    }
    for (const pem of pems) writeOnce(path.join(dir, `${fp16(certFingerprint(pem))}.crt`), pem.endsWith('\n') ? pem : `${pem}\n`);
    return null;
  } catch (err) {
    return `The certificate files could not be written to ${dir || 'the data folder'} (${errorText(err)}); nothing else was changed.`;
  }
}

/** The bot's database login and the folder it reads certificates from, for the address list. */
function appDataPath(instance: InstanceConfig): string {
  return findAppCapabilities(instance.sourceUrl)?.companionDb?.appDataPath || '/data';
}

/** The stored join code, decoded; null when there is none or it no longer decrypts or decodes. */
export function storedJoin(instance: InstanceConfig): JoinCode | null {
  const text = instance.fleetJoin?.code;
  if (!text) return null;
  const d = decodeJoinCode(text);
  return d.ok ? d.code : null;
}

export const sameAddress = (a: { host: string; port: number }, b: { host: string; port: number }) => a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port;

export function rowFp(row: Pick<JoinAddress, 'cert'> | undefined): string | null {
  try { return row ? certFingerprint(row.cert) : null; } catch { return null; }
}

/**
 * The container of a database of the member's bot on this manager that other machines know by this address (the
 * address its own row in the main's list carries), or null. A bot reaches it by that name on the shared Docker network:
 * a container on the same host may not reach the host's own public address. The entry has no certificate check, so only
 * a database of the same bot is taken: the same app (its capability record) and database name, and for a copy the system
 * id its join recorded. A main's record holds no system id, so a main of another fleet of the same bot at a stale
 * address is not told apart.
 */
export function localDatabaseAt(member: InstanceConfig, db: string, addr: { host: string; port: number }): string | null {
  const app = findAppCapabilities(member.sourceUrl);
  if (!app) return null;
  for (const b of containerManager.getAllBots()) {
    if (findAppCapabilities(b.sourceUrl) !== app) continue;
    const m = b.fleetDb;
    const r = m?.replication;
    if (m && r && !m.retiringAt && m.db === db && sameAddress({ host: r.publicHost, port: r.hostPort }, addr)) return m.containerName;
    const c = b.fleetDbReplica;
    const sameSystem = !!b.fleetJoin?.systemId && b.fleetJoin.systemId === member.fleetJoin?.systemId;
    if (c?.publicHost && c.hostPort && c.copyCleared !== true && typeof c.seededAt === 'number' && c.db === db && sameSystem
      && sameAddress({ host: c.publicHost, port: c.hostPort }, addr)) {
      return c.containerName;
    }
  }
  return null;
}

/** The list the bot gets, from the registry alone; null when the stored code cannot be read or the instance holds the main itself. */
export function computeEnvList(instance: InstanceConfig): string[] | null {
  if (instance.fleetDb) return null;
  const join = instance.fleetJoin;
  const code = storedJoin(instance);
  if (!join || !code) return null;
  const rec = instance.fleetDbReplica;
  const local = rec && rec.copyCleared !== true && typeof rec.seededAt === 'number'
    ? { container: rec.containerName, ...(rec.publicHost && rec.hostPort ? { host: rec.publicHost, port: rec.hostPort } : {}) }
    : undefined;
  const mainHere = localDatabaseAt(instance, code.db, code);
  // A list read from another machine can name a newer certificate of the code's own host than the code does.
  const mainRow = join.readFrom ? (join.addresses ?? []).find(a => sameAddress(a, code)) : undefined;
  const others = (join.addresses ?? []).flatMap(a => {
    // A database reached by its container needs no certificate, so its row stays when the certificate does not read.
    const container = localDatabaseAt(instance, code.db, a);
    if (container) return [{ host: a.host, port: a.port, fp: '', container }];
    try { return [{ host: a.host, port: a.port, fp: certFingerprint(a.cert) }]; } catch { return []; }
  });
  return addressList({
    app: code.app,
    db: code.db,
    certDir: `${appDataPath(instance)}/db-certs`,
    local,
    main: { host: code.host, port: code.port, fp: rowFp(mainRow) ?? code.fp, ...(mainHere ? { container: mainHere } : {}) },
    others,
  });
}

/** NM55: the list a replaced main's running bot gets: this machine's database first, the main that replaced it second. */
export function replacedList(instance: InstanceConfig, app: JoinLogin, to: { host: string; port: number; fp: string }): string[] | null {
  const db = instance.fleetDb;
  if (!db) return null;
  const repl = db.replication;
  const mainHere = localDatabaseAt(instance, db.db, to);
  return addressList({
    app,
    db: db.db,
    certDir: `${appDataPath(instance)}/db-certs`,
    local: { container: db.containerName, ...(repl ? { host: repl.publicHost, port: repl.hostPort } : {}) },
    main: { host: to.host, port: to.port, fp: to.fp, ...(mainHere ? { container: mainHere } : {}) },
    others: [],
  });
}

/**
 * F1: the companion URL key holds the computed list. Written and the running bot marked for an Apply only when the
 * value differs. Throws when the env store refuses the write. The instance is read here, in the same synchronous step as
 * the env write, so a join or copy record saved while the caller awaited is never overwritten by an older one.
 */
/** What the running bot answered to a new database list (contract 3's addresses hook, D31). */
export type AddressesOutcome =
  | { state: 'not-running' }
  | { state: 'applied'; note?: string }
  | { state: 'refused'; error: string }
  | { state: 'files'; error: string; next: boolean | null }
  | { state: 'unsupported' }
  /** `unsent`: the list of bots could not be read, so nothing was sent or recorded, and nothing sends it again. */
  | { state: 'pending'; error: string; unsent?: true };

export function addressesState(r: { ok: boolean; status?: number; unknown?: boolean; error?: string; body?: unknown } | 'not-running'): AddressesOutcome {
  if (r === 'not-running') return { state: 'not-running' };
  if (r.ok) {
    const note = (r.body as { note?: unknown } | undefined)?.note;
    return typeof note === 'string' && note ? { state: 'applied', note } : { state: 'applied' };
  }
  if (r.status === 400) return { state: 'refused', error: r.error || 'no reason given' };
  if (r.status === 409) return { state: 'files', error: r.error || 'no reason given', next: null };
  if (r.status === 404) return { state: 'unsupported' };
  return { state: 'pending', error: r.error || 'no reason given' };
}

/** The AD tail a writer adds to its own text; '' when the bot was not running. */
export function addressesText(o: AddressesOutcome | undefined): string {
  if (!o || o.state === 'not-running') return '';
  if (o.state === 'applied') return o.note ? ` The bot took the new database list (${o.note}).` : ' The running bot took the new database list.';
  if (o.state === 'refused') return ` The bot refused the new database list (${o.error}), so it uses the list only from its next start (Apply or Restart on the bot screen).`;
  if (o.state === 'files') {
    if (o.next === true) return ' The running bot keeps its data in files, so it uses the new database list from its next start (Apply or Restart on the bot screen).';
    if (o.next === false) return ' The bot keeps its data in files, and its settings keep it on files, so it does not use the new database list.';
    return ` The running bot keeps its data in files, and the manager can't read the bot's settings, so it can't confirm whether the bot's next start uses the new database list.`;
  }
  if (o.state === 'unsupported') return " This bot's build does not take a new database list while it runs, so it uses the list from its next start (Apply or Restart on the bot screen).";
  if (o.unsent) return ` The new database list was not sent to the bot (${o.error}); a bot that runs uses it from its next start (Apply or Restart on the bot screen).`;
  return ` The manager can't confirm that the running bot took the new database list (${o.error}); it sends the list again every minute until the bot answers.`;
}

/** The bot's own answer timeout is 5 s; the manager waits a little longer. */
export const ADDRESSES_HOOK_MS = 10_000;

const listDigest = (value: string) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);

function recordOffer(instance: InstanceConfig, digest: string, o: AddressesOutcome): void {
  const at = new Date().toISOString();
  const rec = o.state === 'refused' ? { digest, state: 'refused' as const, error: o.error, at }
    : o.state === 'unsupported' ? { digest, state: 'unsupported' as const, at }
    : o.state === 'pending' ? { digest, state: 'pending' as const, error: o.error, at }
    : null;
  try {
    if (rec || instance.addressesPush) containerManager.updateInstanceAddressesPush(instance.id, rec);
  } catch (err) {
    console.error(`[Switch] ${instance.displayName}: the outcome of the database list offer could not be recorded (${errorText(err)})`);
  }
}

/**
 * Contract 3's addresses hook (D31): the URL key's value offered to the running bot. A bot that is not running reads
 * the env at its next start, so nothing is sent or recorded. The env value is never undone, whatever the answer.
 */
export async function sendAddresses(botId: string): Promise<AddressesOutcome> {
  const instance = containerManager.getBot(botId);
  const key = instance ? findAppCapabilities(instance.sourceUrl)?.companionDb?.env.url : undefined;
  if (!instance && containerManager.registryFault()) return { state: 'pending', error: containerManager.faultReason('Bot not found'), unsent: true };
  if (!instance || !key) return { state: 'not-running' };
  const value = (envManager.getEnvVars(botId)[key] || '').trim();
  const outcome = await offerAddresses(botId, value);
  if (outcome.state !== 'not-running') recordOffer(containerManager.getBot(botId) ?? instance, listDigest(value), outcome);
  return outcome;
}

/** A list offered to the running bot through the addresses hook; nothing is recorded. */
export async function offerAddresses(botId: string, value: string): Promise<AddressesOutcome> {
  const instance = containerManager.getBot(botId);
  if (!instance || await containerManager.appContainerRunning(botId) !== true) return { state: 'not-running' };
  let outcome = addressesState(await callAppHook(instance, 'addresses', 'POST', { url: value }, ADDRESSES_HOOK_MS));
  if (outcome.state === 'files') {
    const place = dataPlace(containerManager.getBot(botId) ?? instance);
    outcome = { ...outcome, next: place === 'outside' ? true : place === 'json' ? false : null };
  }
  return outcome;
}

/** AD-LOG's words for an outcome. */
export function addressesLogText(o: AddressesOutcome): string {
  if (o.state === 'applied') return 'took the new database list';
  if (o.state === 'refused') return `refused the new database list (${o.error})`;
  if (o.state === 'files') return 'keeps its data in files and did not take the new database list';
  if (o.state === 'unsupported') return 'has no hook for a new database list';
  return o.state === 'pending' ? `did not confirm the new database list (${o.error}); the manager sends it again every minute` : 'is not running';
}

/** N-h: a pending offer sent again while the env value is the one it was for; a newer value drops it. */
export async function retryAddresses(botId: string): Promise<void> {
  const instance = containerManager.getBot(botId);
  const push = instance?.addressesPush;
  if (!instance || push?.state !== 'pending') return;
  const key = findAppCapabilities(instance.sourceUrl)?.companionDb?.env.url;
  const value = key ? (envManager.getEnvVars(botId)[key] || '').trim() : '';
  if (!key || listDigest(value) !== push.digest || await containerManager.appContainerRunning(botId) === false) {
    recordOffer(instance, push.digest, { state: 'not-running' });
    return;
  }
  const o = await sendAddresses(botId);
  if (o.state !== 'pending' && o.state !== 'not-running') {
    const line = `[Switch] ${instance.displayName}: the running bot ${addressesLogText(o)}`;
    if (o.state === 'applied') console.log(line); else console.warn(line);
  }
}

/** Writes the database list into the bot's env when it changed; throws while the list of bots cannot be read. */
export async function writeEnvList(botId: string, opts: { mark?: boolean } = {}): Promise<{ changed: boolean; markError?: string; addresses?: AddressesOutcome }> {
  const instance = containerManager.getBot(botId);
  if (!instance && containerManager.registryFault()) throw new Error(containerManager.faultReason('Bot not found'));
  if (!instance) return { changed: false };
  const key = findAppCapabilities(instance.sourceUrl)?.companionDb?.env.url;
  const list = computeEnvList(instance);
  if (!key || !list || list.length === 0) return { changed: false };
  const value = formatBackendUrlList(list);
  if ((envManager.getEnvVars(instance.id)[key] || '').trim() === value) return { changed: false };
  envManager.setEnvVars(instance.id, { [key]: value });
  const addresses = await sendAddresses(botId);
  if (opts.mark === false) return { changed: true, addresses };
  try {
    await containerManager.markPendingApplyIfRunning(instance.id);
    return { changed: true, addresses };
  } catch (err) {
    return { changed: true, addresses, markError: errorText(err) };
  }
}

/** The copy's own facts, read over docker exec: in recovery, system id, timeline, position, and whether it streams. */
export interface CopyFacts {
  inRecovery: boolean;
  streaming: boolean;
  systemId: string;
  timeline: number;
  lsn: bigint;
}

export async function readCopyFacts(rec: { containerName: string; user?: string; db?: string }): Promise<{ ok: true; facts: CopyFacts } | { ok: false; reason: string }> {
  if (!rec.user || !rec.db) return { ok: false, reason: 'its record has no database identity to read it with' };
  const sql = `SELECT pg_is_in_recovery()::text, COALESCE((SELECT status FROM pg_stat_wal_receiver LIMIT 1), ''),
    (SELECT system_identifier FROM pg_control_system()), (SELECT timeline_id FROM pg_control_checkpoint()),
    COALESCE(GREATEST(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn())::text, pg_current_wal_lsn()::text)`;
  const r = await new Promise<{ ok: boolean; out: string }>(resolve => {
    execFileGuarded('docker', dbLogin.clusterPsql(rec.containerName, sql).args, { timeout: COPY_TIMEOUT_MS }, (err, stdout, stderr) => resolve({ ok: !err, out: err ? String(stderr || err.message) : String(stdout) }));
  });
  if (!r.ok) return { ok: false, reason: "the copy's database did not answer" };
  const [rec_, status, systemId, timeline, lsnText] = r.out.trim().split('|');
  const lsn = lsnToBigInt(lsnText);
  if ((rec_ !== 'true' && rec_ !== 'false') || !/^\d+$/.test(systemId || '') || !/^\d+$/.test(timeline || '') || lsn === null) {
    return { ok: false, reason: "the copy's database did not answer" };
  }
  return { ok: true, facts: { inRecovery: rec_ === 'true', streaming: status === 'streaming', systemId, timeline: Number(timeline), lsn } };
}

/** How long a step that just started the copy's container waits for its database. */
export const COPY_WAIT = { ms: 60_000, pauseMs: 2_000 };

/** readCopyFacts tried again until COPY_WAIT's end. */
export async function readCopyFactsWhenUp(rec: Parameters<typeof readCopyFacts>[0]): ReturnType<typeof readCopyFacts> {
  const deadline = Date.now() + COPY_WAIT.ms;
  for (;;) {
    const read = await readCopyFacts(rec);
    if (read.ok || Date.now() + COPY_WAIT.pauseMs > deadline) return read;
    await new Promise(resolve => setTimeout(resolve, COPY_WAIT.pauseMs));
  }
}

/** Start is refused while the database list is owed, so the steps that end that start a stopped copy themselves. Why it did not start, or null. */
export async function startOwedCopy(instance: InstanceConfig): Promise<string | null> {
  const rec = instance.fleetDbReplica;
  if (!rec || rec.copyCleared === true || joinOwed(instance) === null) return null;
  if (await containerManager.containerRunningExact(rec.containerName) !== false) return null;
  const up = await containerManager.applyFleetDbReplicaService(instance.id)
    .catch((err: unknown) => ({ success: false, error: errorText(err) }));
  return up.success ? null : up.error || 'no reason given';
}

/** The copy's own server certificate, read from its running container. */
export function readCopyCert(containerName: string): Promise<string | null> {
  return new Promise(resolve => {
    execFileGuarded('docker', ['exec', containerName, 'cat', `${PGDATA}/server.crt`], { timeout: READ_TIMEOUT_MS }, (err, stdout) => {
      const pem = err ? '' : String(stdout).trim();
      resolve(CERT_PEM_RE.test(pem) ? pem : null);
    });
  });
}

export { machineNameOf };

/** What the mint of this machine's login answered (3.5 step 4, R22); `skipped` for a code whose login is a machine's. */
export type MintAnswer = { kind: 'created' | 'exists' | 'skipped' } | { kind: 'login-refused' | 'failed'; reason: string };

export const MINT_SQL = "\\getenv v SMDB_COPY_VERIFIER\nSELECT smdb_manager.add_copy_login(:'name', :'v');\n";

/**
 * 3.5: this machine's own login on the main the code names. The password is made and saved first when none is
 * stored; then the code's join login mints the machine's login, unless the code already names a machine login. Only
 * steps the operator starts call this.
 */
export async function ensureCopyLogin(instance: InstanceConfig, code: JoinCode, pem: string): Promise<{ ok: true; login: PrimaryLogin; minted: MintAnswer } | { ok: false; error: string }> {
  let password = instance.fleetLogin?.password;
  if (typeof password !== 'string' || password === '') {
    if (COPY_LOGIN_RE.test(code.repl.user)) return { ok: false, error: probeFailureText(code, { ok: false, kind: 'nologin', reason: NO_OWN_LOGIN }) };
    password = crypto.randomBytes(24).toString('base64url');
    try {
      containerManager.updateInstanceFleetLogin(instance.id, { password });
    } catch (err) {
      return { ok: false, error: joinSaveText(errorText(err)) };
    }
  }
  const login: PrimaryLogin = { user: copyLogin(instance.id), password, host: code.host, port: code.port, db: code.db };
  if (COPY_LOGIN_RE.test(code.repl.user)) return { ok: true, login, minted: { kind: 'skipped' } };
  let verifier: string;
  try {
    verifier = scramSha256Verifier(password);
  } catch (err) {
    return { ok: false, error: joinMintText(code.host, code.port, errorText(err)) };
  }
  const joinLogin: PrimaryLogin = { user: code.repl.user, password: code.repl.password, host: code.host, port: code.port, db: 'postgres' };
  const name = `${instance.sanitizedName}-fleet-join-login`;
  const mount = `${ensureProbeCert(instance.id, code.fp, pem)}:/primary-ca.crt:ro`;
  await dockerRm(name);
  const r = await runPrimaryClient(name, joinLogin, [mount], 'sh',
    ['-c', 'psql -X "$1" -v ON_ERROR_STOP=1 -qAt -v name="$2" -f -', 'sh', seedDsnFor(joinLogin), login.user], CLIENT_TIMEOUT_MS,
    { env: { SMDB_COPY_VERIFIER: verifier }, stdin: MINT_SQL });
  const clean = (text: string) => redactSecrets(text, [password as string, code.repl.password, verifier]);
  if (r.ok) {
    const last = r.stdout.trim().split('\n').pop()?.trim() ?? '';
    if (last === 'blocked') return { ok: false, error: joinBlockedText(code.host, code.port, login.user) };
    if (last === 'created' || last === 'exists') return { ok: true, login, minted: { kind: last } };
    return { ok: true, login, minted: { kind: 'failed', reason: 'the main gave an answer the manager does not read' } };
  }
  if (!r.timedOut && isLoginRefusal(r.stderr) && !/\bERROR:/.test(r.stderr)) {
    return { ok: true, login, minted: { kind: 'login-refused', reason: clean(firstReason(r.stderr)) } };
  }
  return { ok: true, login, minted: { kind: 'failed', reason: clean(clientReason(r, CLIENT_TIMEOUT_MS, code)).replace(/^.*?smdb-join: /, '') } };
}

/** The text for a failed probe as this machine's login, chosen by the mint's answer when the main refused the login (R22). */
export function ownProbeFailureText(code: JoinCode, own: { login: PrimaryLogin; minted: MintAnswer }, p: Extract<MainProbe, { ok: false }>): string {
  if (p.kind !== 'login') return probeFailureText(code, p);
  const m = own.minted;
  if (m.kind === 'login-refused') return joinCodeOldText(code.host, code.port, m.reason);
  if (m.kind === 'exists') return joinTakenText(code.host, code.port, own.login.user, p.reason);
  if (m.kind === 'failed') return joinMintText(code.host, code.port, m.reason);
  return loginRefusedText(code.host, code.port, p.reason);
}

export type JoinResult = { success: true; message: string; addressCount: number } | { success: false; error: string };

export interface JoinOpts {
  inBuild?: boolean;
  /** The caller holds the instance's op lock already: the join runs in it and marks the bot for an Apply as a normal join does. */
  inLock?: boolean;
  /** The watcher's retry of an owed join: it mints no login and starts no container. */
  auto?: boolean;
  emit?: (msg: string) => void;
}

const COMPANION_REFUSAL = 'This app declares no managed database companion';

/** J2's checks that need no network; null admits. */
function joinAdmission(instance: InstanceConfig, code: JoinCode): string | null {
  const spec = findAppCapabilities(instance.sourceUrl)?.companionDb;
  if (!spec) return COMPANION_REFUSAL;
  const own = instance.fleetDb?.replication;
  if (own && own.publicHost?.toLowerCase() === code.host.toLowerCase() && own.hostPort === code.port) return "That join code is this instance's own database.";
  if (instance.fleetDb) return 'This instance holds the main database itself, so it cannot join another one.';
  const store = envManager.getEnvVarsWithStatus(instance.id);
  if (store.corrupt) return 'The env store for this instance cannot be read (a copy is kept beside it as storage.json.corrupt-<time> when it could be read); restore it before joining';
  // An instance whose own database a rebuild retired is no files bot, whatever its mode key says: the join writes the key.
  if (spec.env.mode && joinOwed(instance) === null) {
    const merged = { ...(instance.envVars ?? {}), ...store.vars };
    if ((merged[spec.env.mode.key] || '').trim().toLowerCase() !== spec.env.mode.value) {
      return 'This bot keeps its data in JSON files (Data Backend is file). Set Data Backend to postgres in the env editor first; a bot that already holds data in JSON files moves it with the JSON-to-Postgres migration instead.';
    }
  }
  const fault = containerManager.registryFault();
  if (fault) return fault;
  return null;
}

async function joinRun(found: InstanceConfig, code: JoinCode, text: string, opts: JoinOpts): Promise<JoinResult> {
  const result = await joinSteps(found, code, text, opts);
  if (!result.success) notePendingError(found.id, text, result.error);
  return result;
}

/** The last reason an owed join with the stored code did not finish, for the refusals and the Database screen. */
function notePendingError(botId: string, tried: string, error: string): void {
  const join = containerManager.getBot(botId)?.fleetJoin;
  if (!join?.pending || join.code !== tried || join.pending.error === error) return;
  try {
    containerManager.updateInstanceFleetJoin(botId, { ...join, pending: { ...join.pending, error } });
  } catch (err) {
    console.error(`[FleetCopy] ${botId}: the reason the join did not finish could not be recorded (${errorText(err)}): ${error}`);
  }
}

/** The app's mode key at its companion value, in the env store and on the record; the error, or null. */
async function writeCompanionMode(botId: string): Promise<string | null> {
  const instance = containerManager.getBot(botId);
  if (!instance && containerManager.registryFault()) return containerManager.faultReason('Bot not found');
  const mode = findAppCapabilities(instance?.sourceUrl)?.companionDb?.env.mode;
  if (!instance || !mode) return null;
  const is = (value: string | undefined) => (value || '').trim().toLowerCase() === mode.value;
  try {
    if (is(instance.envVars?.[mode.key]) && is(envManager.getEnvVars(botId)[mode.key])) return null;
    await containerManager.updateBot(botId, { envVars: { [mode.key]: mode.value } });
    return null;
  } catch (err) {
    return errorText(err);
  }
}

/** Ends an owed join: the list is read back as written, then the record's mark goes. The error, or null. */
async function endPending(botId: string, spec: { env: { url: string } }): Promise<string | null> {
  const instance = containerManager.getBot(botId);
  if (!instance?.fleetJoin) return containerManager.faultReason('the join record is gone');
  const list = computeEnvList(instance);
  if (!list?.length || (envManager.getEnvVars(botId)[spec.env.url] || '').trim() !== formatBackendUrlList(list)) {
    return 'the Database URL does not hold the database list';
  }
  const { pending: _owed, ...done } = instance.fleetJoin;
  try {
    containerManager.updateInstanceFleetJoin(botId, done);
    return null;
  } catch (err) {
    return errorText(err);
  }
}

/** What starts the bot of an instance whose owed join just finished. */
function startWords(instance: InstanceConfig): string {
  const state = instance.maintenance?.state ?? 'running';
  if (state === 'off' || instance.laneStoppedAt !== undefined) return 'choose Running on the State screen to start it';
  return state === 'running' ? 'press Start on the bot screen to start it' : 'choose Running on the State screen, then press Start on the bot screen if it is still stopped';
}

async function joinSteps(found: InstanceConfig, code: JoinCode, text: string, opts: JoinOpts): Promise<JoinResult> {
  let instance = found;
  const refusal = joinAdmission(instance, code);
  if (refusal) return { success: false, error: refusal };
  const owed = joinOwed(instance);
  const down = owed && !opts.auto ? await startOwedCopy(instance) : null;
  if (down) return { success: false, error: `The copy on this machine is stopped and did not start (${down}), so the manager can't confirm it belongs to the database in this join code; the bot's database list was not written. Once docker can start it, press Join with the current main's join code again.` };
  const cert = await mainCertificate(code);
  if (!cert.ok) return { success: false, error: cert.text };
  const pulled = await ensureClientImage();
  if (pulled) return { success: false, error: pulled };
  const stored = opts.auto ? copyLoginOf(instance, code) : null;
  const own = opts.auto
    ? stored ? { ok: true as const, login: stored, minted: { kind: 'skipped' as const } } : { ok: false as const, error: "This machine's own login to the main is not stored, and the automatic try makes none; Join with the current main's join code makes one." }
    : await ensureCopyLogin(instance, code, cert.pem);
  if (!own.ok) return { success: false, error: own.error };
  instance = { ...instance, fleetLogin: { password: own.login.password } };
  const probe = await mainProbe(instance, code, cert.pem);
  if (!probe.ok) return { success: false, error: ownProbeFailureText(code, own, probe) };
  if (probe.facts.inRecovery) return { success: false, error: inRecoveryText(code.host, code.port) };
  const rec = instance.fleetDbReplica;
  if (rec && rec.copyCleared !== true) {
    const copy = owed && !opts.auto ? await readCopyFactsWhenUp(rec) : await readCopyFacts(rec);
    if (!copy.ok) return { success: false, error: `The copy on this machine did not answer, so the manager can't confirm it belongs to the database in this join code; nothing was changed. ${owed ? "Join with the current main's join code starts a copy that is stopped." : 'Start the instance and try again.'}` };
    if (copy.facts.systemId !== probe.facts.systemId) {
      return { success: false, error: `This join code is for a different database (system id ${probe.facts.systemId}) from the copy on this machine (system id ${copy.facts.systemId}); nothing was changed. Remove the copy first to follow that database.` };
    }
  }
  const listed = await readAddresses(instance, code, cert.pem);
  const prior = instance.fleetJoin;
  const same = !!prior && prior.code === text;
  // A failed read keeps what was known about the same main; another main starts from itself alone and is read again at the next check.
  const sameMain = same || (!!prior && prior.host === code.host && prior.port === code.port && !!prior.systemId && prior.systemId === probe.facts.systemId);
  const kept = !listed.ok && sameMain ? prior : undefined;
  // The code just proved the certificate at its own address, so a kept row with another one goes.
  const addresses = listed.ok ? listed.addresses : (kept?.addresses ?? []).filter(a => !sameAddress(a, code) || rowFp(a) === code.fp);
  const readAt = listed.ok ? Date.now() : kept?.addressesReadAt;
  const certError = await writeCertFiles(instance, [cert.pem, ...addresses.map(a => a.cert)]);
  if (certError) return { success: false, error: certError };
  const record: FleetJoinRecord = {
    code: text,
    host: code.host,
    port: code.port,
    db: code.db,
    fp: code.fp,
    machine: code.machine,
    joinedAt: new Date().toISOString(),
    systemId: probe.facts.systemId,
    addresses,
    ...(typeof readAt === 'number' ? { addressesReadAt: readAt } : {}),
    ...(listed.ok ? (listed.generation === undefined ? {} : { generation: listed.generation })
      : { ...(kept?.generation === undefined ? {} : { generation: kept.generation }), ...(kept?.readFrom ? { readFrom: kept.readFrom } : {}) }),
    ...(listed.ok ? {} : { addressesError: `The list of the other databases could not be read from the main (${listed.reason}); the manager tries again within an hour.` }),
    ...(owed ? { pending: { since: prior?.pending?.since ?? new Date().toISOString() } } : {}),
  };
  try {
    containerManager.updateInstanceFleetJoin(instance.id, same && prior ? { ...record, joinedAt: prior.joinedAt } : record);
  } catch (err) {
    return { success: false, error: `The join code could not be saved (${errorText(err)}); the database addresses were not changed.` };
  }
  const saved = containerManager.getBot(instance.id);
  const copy = saved?.fleetDbReplica;
  if (saved && copy && copy.copyCleared !== true && typeof copy.seededAt === 'number' && copy.publicHost) {
    const registered = await registerOwnCopy(saved, cert.pem);
    if (registered) console.warn(`[FleetCopy] ${instance.displayName}: the copy's address could not be added to the main's list: ${registered}`);
  }
  const count = computeEnvList(containerManager.getBot(instance.id) ?? instance)?.length ?? 1;
  const companion = findAppCapabilities(instance.sourceUrl)?.companionDb;
  if (owed && companion?.env.mode) {
    const modeError = await writeCompanionMode(instance.id);
    if (modeError) return { success: false, error: `The join code is saved, but ${companion.env.mode.key} could not be set to ${companion.env.mode.value} (${modeError}), so the bot's database list was not written. The manager tries again within 5 minutes; Join with the current main's join code tries now.` };
  }
  let written: { changed: boolean; markError?: string; addresses?: AddressesOutcome };
  try {
    written = await writeEnvList(instance.id, { mark: !opts.inBuild });
  } catch (err) {
    const again = owed ? "The manager tries again within 5 minutes; Join with the current main's join code tries now." : 'The manager writes it again within 5 minutes; press Join again to try now.';
    return { success: false, error: `The join code is saved, but the Database URL could not be written (${errorText(err)}). ${again}` };
  }
  if (owed && companion) {
    const left = await endPending(instance.id, companion);
    if (left) return { success: false, error: `The join code is saved, but the manager could not record that the join finished (${left}), so the bot does not start yet. The manager tries again within 5 minutes; Join with the current main's join code tries now.` };
  }
  const filesOnly = written.addresses?.state === 'files' && written.addresses.next !== true;
  let message = filesOnly
    ? `Joined the main at ${code.host}:${code.port}.${addressesText(written.addresses)}`
    : written.addresses?.state === 'applied'
    ? `Joined the main at ${code.host}:${code.port}. The bot uses the ${count} database address(es) now.${addressesText(written.addresses)}`
    : `Joined the main at ${code.host}:${code.port}. The bot uses the ${count} database address(es) from its next start${owed && written.addresses?.state === 'not-running' && instance.status !== 'running' ? `; ${startWords(containerManager.getBot(instance.id) ?? instance)}` : ' (Apply or Restart on the bot screen)'}.${addressesText(written.addresses)}`;
  if (rec && (rec.primaryHost !== code.host || rec.primaryPort !== code.port)) {
    message += ` The copy on this machine still follows ${rec.primaryHost}:${rec.primaryPort}; press Re-seed to rebuild it from ${code.host}:${code.port}.`;
  }
  if (!listed.ok) message += ` ${record.addressesError}`;
  if (written.markError) message += ` The manager could not record that the bot must be recreated (${written.markError}); Restart the instance so the bot uses them.`;
  return { success: true, message, addressCount: count };
}

/** O3 and O4: join the main a code names. Outside a build it takes the instance's op lock. */
export async function joinFleet(instance: InstanceConfig, codeText: string, opts: JoinOpts = {}): Promise<JoinResult> {
  const text = String(codeText ?? '').replace(/\s+/g, '');
  const decoded = decodeJoinCode(text);
  if (!decoded.ok) return { success: false, error: `This is not a join code: ${decoded.why}` };
  if (opts.inBuild) return joinRun(instance, decoded.code, text, opts);
  if (opts.inLock) {
    const fresh = containerManager.getBot(instance.id);
    return fresh ? joinRun(fresh, decoded.code, text, opts) : { success: false, error: containerManager.noBotText() };
  }
  if (!findAppCapabilities(instance.sourceUrl)?.companionDb) return { success: false, error: COMPANION_REFUSAL };
  const busy = containerManager.isBotBusy(instance.id);
  if (busy) return { success: false, error: `Operation '${busy}' is running on this instance; wait for it to finish` };
  try {
    return await containerManager.withExternalBotOp(instance.id, 'fleet-join', async () => {
      const fresh = containerManager.getBot(instance.id);
      if (!fresh) return { success: false as const, error: containerManager.noBot().error };
      return joinRun(fresh, decoded.code, text, opts);
    });
  } catch (err) {
    return { success: false, error: errorText(err) };
  }
}

/**
 * O4: a join code pasted into the Database URL field is joined by the build that finds it. Returns the refusal the
 * build ends with, or null.
 */
export async function resolveStoredJoinCode(instance: InstanceConfig, emit: (msg: string, type?: 'info' | 'error' | 'warning' | 'system') => void): Promise<string | null> {
  const key = findAppCapabilities(instance.sourceUrl)?.companionDb?.env.url;
  if (!key) return null;
  let stored = '';
  try {
    stored = (envManager.getEnvVars(instance.id)[key] || '').trim();
  } catch {
    return null;
  }
  if (!isJoinCode(stored)) return null;
  const text = stored.replace(/\s+/g, '');
  if (instance.fleetJoin?.code === text) {
    try {
      await writeEnvList(instance.id, { mark: false });
      return null;
    } catch (err) {
      return `The join code in the Database URL could not be used: The join code is saved, but the Database URL could not be written (${errorText(err)}).`;
    }
  }
  emit('[Fleet] Checking the join code in the Database URL...');
  const result = await joinFleet(instance, text, { inBuild: true });
  if (!result.success) {
    const error = `The join code in the Database URL could not be used: ${result.error}`;
    emit(`[Error] ${error}`, 'error');
    return error;
  }
  const decoded = decodeJoinCode(text);
  const where = decoded.ok ? `${decoded.code.host}:${decoded.code.port}` : 'the main';
  emit(`[Fleet] Joined the main at ${where}; the Database URL now lists ${result.addressCount} database address(es)`);
  return null;
}

/** The copy's own address row, when this machine holds a seeded copy with an address. */
async function ownRow(instance: InstanceConfig): Promise<CopyAddress | null> {
  const rec = instance.fleetDbReplica;
  if (!rec || rec.copyCleared === true || typeof rec.seededAt !== 'number' || !rec.publicHost || !rec.hostPort) return null;
  const cert = await readCopyCert(rec.containerName);
  if (!cert) return null;
  return { host: rec.publicHost, port: rec.hostPort, cert, machine: machineNameOf(instance) };
}

/** Registers this machine's copy on the main's list; null when done or nothing to register, else the reason. `at`: a main other than the stored code's. */
export async function registerOwnCopy(instance: InstanceConfig, pem?: string, at?: JoinCode): Promise<string | null> {
  const code = at ?? storedJoin(instance);
  if (!code) return 'the stored join code cannot be read';
  const row = await ownRow(instance);
  if (!row) return instance.fleetDbReplica?.publicHost ? "the copy's certificate could not be read" : null;
  let mainPem = pem;
  if (!mainPem) {
    const cert = await mainCertificate(code);
    if (!cert.ok) return cert.reason;
    mainPem = cert.pem;
  }
  return registerAddress(instance, code, mainPem, row);
}

/** A database of this bot that answered the search, and how it answered. */
interface Answered { code: JoinCode; pem: string; writable: boolean; generation: number | null; receiveMark: boolean | null }

/** The main at the join code's own host, or why it is not read there; `search` when another address may be the main. */
type CodeHostRead =
  | { ok: true; code: JoinCode; pem: string; systemId: string; addresses: JoinAddress[]; generation?: number }
  | { ok: false; error: string; search: boolean; answered?: Answered };

async function readCodeHost(instance: InstanceConfig, join: FleetJoinRecord, code: JoinCode): Promise<CodeHostRead> {
  const stop = (error: string): CodeHostRead => ({ ok: false, error, search: false });
  const look = (error: string, answered?: Answered): CodeHostRead => ({ ok: false, error, search: true, ...(answered ? { answered } : {}) });
  const cert = await mainCertificate(code);
  if (!cert.ok) return look(cert.text);
  const probe = await mainProbe(instance, code, cert.pem);
  if (!probe.ok) return probe.kind === 'nologin' ? stop(probeFailureText(code, probe)) : look(probeFailureText(code, probe));
  const sameSystem = !join.systemId || probe.facts.systemId === join.systemId;
  if (probe.facts.inRecovery) return look(inRecoveryText(code.host, code.port), sameSystem ? { code, pem: cert.pem, writable: false, generation: null, receiveMark: null } : undefined);
  if (!sameSystem) {
    return look(`The database at ${code.host}:${code.port} is not the one this machine joined (its system id changed), so the address list was not updated; copy a new join code from the main's manager.`);
  }
  const notTaken = (receiveMark: boolean | null, generation: number | null) =>
    look(`The database at ${code.host}:${code.port} ${receiveMark ? IN_PUSH : PUSH_UNREAD}, so the address list was not taken from it.`, { code, pem: cert.pem, writable: true, generation, receiveMark });
  const listed = await readAddresses(instance, code, cert.pem);
  if (!listed.ok) {
    // A push that broke off before the manager's tables leaves no list to read.
    const p = await peerProbe(instance, code, cert.pem, 'refresh');
    if ('receiveMark' in p && p.receiveMark) return notTaken(true, p.gen?.generation ?? null);
    return stop(`The list of the other databases could not be read from the main (${listed.reason}); the manager tries again within 5 minutes.`);
  }
  if (join.generation !== undefined && (listed.generation === undefined || listed.generation < join.generation)) {
    const holds = listed.generation === undefined ? 'did not give its generation' : `holds generation ${listed.generation}, below the ${join.generation} this machine read before`;
    return look(`The database at ${code.host}:${code.port} accepts writes but ${holds}, so the address list was not taken from it.`, { code, pem: cert.pem, writable: true, generation: listed.generation ?? null, receiveMark: null });
  }
  const p = await peerProbe(instance, code, cert.pem, 'refresh');
  const receiveMark = 'receiveMark' in p ? p.receiveMark : null;
  if (receiveMark !== false) {
    return notTaken(receiveMark, listed.generation ?? null);
  }
  return { ok: true, code, pem: cert.pem, systemId: probe.facts.systemId, addresses: listed.addresses, ...(listed.generation === undefined ? {} : { generation: listed.generation }) };
}

/** What a database whose receive mark says that a push runs or broke off in it does. */
export const RECEIVING = 'is receiving a push, or holds one that did not finish';
const IN_PUSH = `accepts writes, but ${RECEIVING}`;
const PUSH_UNREAD = 'accepts writes, but whether it holds a push that did not finish could not be read';

type Moved = { main: Answered & { generation: number } } | { error: string };

/** The code of a listed database, read as this machine's own login. */
export function codeOfRow(instance: InstanceConfig, code: JoinCode, row: JoinAddress): JoinCode | null {
  const fp = rowFp(row);
  if (fp === null) return null;
  const own = copyLoginOf(instance, code);
  return { ...code, host: row.host, port: row.port, fp, machine: row.machine, ...(own ? { repl: { user: own.user, password: own.password } } : {}) };
}

/** The list's addresses other than the code's own, which stays in when the list names another certificate for it. */
export function otherAddresses(instance: InstanceConfig, rows: JoinAddress[], code: JoinCode): JoinCode[] {
  return rows.flatMap(a => {
    const c = codeOfRow(instance, code, a);
    return !c || (sameAddress(a, code) && c.fp === code.fp) ? [] : [c];
  });
}

/** How one database of the list answered, read with its own stored certificate as this machine's own login. */
export type ListRead = { code: JoinCode } & (
  | { kind: 'writable' | 'in-recovery'; pem: string; gen: GenRow | null; receiveMark: boolean | null }
  | { kind: 'fenced' | 'unread'; reason: string });

export async function readListed(instance: InstanceConfig, other: JoinCode, systemId: string, suffix: string): Promise<ListRead> {
  const cert = await mainCertificate(other);
  if (!cert.ok) return { code: other, kind: 'unread', reason: cert.kind === 'fingerprint' ? `it shows another certificate, ${cert.reason}` : cert.reason };
  const p = await peerProbe(instance, other, cert.pem, suffix);
  if ('systemId' in p && p.systemId !== systemId) return { code: other, kind: 'unread', reason: `another database answers there, system id ${p.systemId}` };
  if ('reason' in p) return { code: other, kind: p.kind === 'fenced' ? 'fenced' : 'unread', reason: p.reason };
  return { code: other, kind: p.kind, pem: cert.pem, gen: p.gen, receiveMark: p.receiveMark };
}

/** The main's machine where the list was last read, when that is not the join code's own address; null otherwise. */
export function movedMain(join: FleetJoinRecord | undefined): NonNullable<FleetJoinRecord['readFrom']> | null {
  return join?.readFrom && !sameAddress(join.readFrom, join) ? join.readFrom : null;
}

/** The code that reaches the main: the machine the list was last read from, else the stored code. */
export function currentMainCode(instance: InstanceConfig): JoinCode | null {
  const code = storedJoin(instance);
  const moved = movedMain(instance.fleetJoin);
  const row = moved && (instance.fleetJoin?.addresses ?? []).find(a => sameAddress(a, moved));
  return code && row ? codeOfRow(instance, code, row) ?? code : code;
}

/**
 * The main among the other addresses of the list, each read with its own stored certificate as this machine's own
 * login: the one that accepts writes, with the join's system id and a generation above that of every other one that
 * accepts writes, not below any that answers nor the one this machine read before. One that a push began to fill and did
 * not finish does not count, and one whose mark did not read is not taken. Null when the list has no other address.
 */
async function findMovedMain(instance: InstanceConfig, join: FleetJoinRecord, code: JoinCode, host: Extract<CodeHostRead, { ok: false }>): Promise<Moved | null> {
  const others = otherAddresses(instance, join.addresses ?? [], code);
  if (others.length === 0) return null;
  if (!join.systemId) return { error: "The other databases of the list were not tried, because the main's system id is not on record here; Join with the current main's join code records it." };
  const answered: Answered[] = [];
  const why: string[] = [];
  const at = (c: JoinCode) => `${c.host}:${c.port}`;
  if (host.answered) {
    let own = host.answered;
    if (!own.writable) {
      const p = await peerProbe(instance, own.code, own.pem, 'refresh');
      if (p.kind === 'in-recovery' && p.systemId === join.systemId) own = { ...own, generation: p.gen?.generation ?? 0 };
      if (p.kind === 'writable' && p.systemId === join.systemId) own = { ...own, writable: true, generation: p.gen?.generation ?? 0, receiveMark: p.receiveMark };
    }
    answered.push(own);
  }
  for (const other of others) {
    const p = await readListed(instance, other, join.systemId, 'refresh');
    if ('reason' in p) why.push(`${at(other)} (${p.reason})`);
    else {
      answered.push({ code: other, pem: p.pem, writable: p.kind === 'writable', generation: p.gen?.generation ?? 0, receiveMark: p.receiveMark });
      if (p.kind === 'in-recovery') why.push(`${at(other)} (it follows another database)`);
    }
  }
  const before = join.generation ?? 0;
  const accepting = answered.filter(a => a.writable);
  const inPush = accepting.filter(a => a.receiveMark === true);
  const writable = accepting.filter(a => !inPush.includes(a));
  const top = Math.max(...answered.filter(a => !inPush.includes(a)).map(a => a.generation ?? 0));
  const highest = writable.filter(a => a.generation === top);
  // A switch writes a higher generation, so only a tie at the top, or one that was not read, leaves the main unknown.
  if (highest.length > 1 || (writable.length > 1 && writable.some(a => a.generation === null))) {
    const names = writable.map(a => `${at(a.code)} (generation ${a.generation ?? 'not read'})`).join(' and ');
    return { error: `${writable.length} databases accept writes: ${names}. The manager can't confirm which one is the main, so the address list was taken from none of them.` };
  }
  const main = highest.find(a => a.code !== code);
  if (main && main.receiveMark === false && top >= before) return { main: { ...main, generation: top } };
  why.push(...inPush.filter(a => a.code !== code).map(a => `${at(a.code)} (it ${IN_PUSH})`));
  for (const a of writable) {
    if (a.code === code) continue;
    if (a === main && top >= before) { why.push(`${at(a.code)} (it ${PUSH_UNREAD})`); continue; }
    const above = answered.find(o => (o.generation ?? 0) > (a.generation ?? 0));
    why.push(`${at(a.code)} (it accepts writes, but holds generation ${a.generation}, below ${above ? `the ${above.generation} at ${at(above.code)}` : `the ${join.generation} this machine read before`})`);
  }
  return { error: `The manager also tried the other databases of the list and found the main at none of them: ${why.join('; ')}.` };
}

/** F2 and F3: the hourly read of the main, at the join code's host or where the main moved. Records the error and keeps the list on any failure. */
export async function refreshJoin(instance: InstanceConfig): Promise<void> {
  const join = instance.fleetJoin;
  if (!join) return;
  const code = storedJoin(instance);
  if (!code) return;
  const startedCode = join.code;
  const keep = (error: string) => {
    const now = containerManager.getBot(instance.id);
    if (!now?.fleetJoin || now.fleetJoin.code !== startedCode) return;
    containerManager.updateInstanceFleetJoin(instance.id, { ...now.fleetJoin, addressesError: error });
  };
  const host = await readCodeHost(instance, join, code);
  let read: Omit<Extract<CodeHostRead, { ok: true }>, 'ok'>;
  if (host.ok) {
    read = host;
  } else {
    const moved = host.search ? await findMovedMain(instance, join, code, host) : null;
    if (!moved) return keep(host.error);
    if ('error' in moved) return keep(`${host.error} ${moved.error}`);
    const { main } = moved;
    const listed = await readAddresses(instance, main.code, main.pem);
    if (!listed.ok) return keep(`${host.error} The database at ${main.code.host}:${main.code.port} (${main.code.machine}) is the main now, but its list of the databases could not be read (${listed.reason}); the manager tries again within 5 minutes.`);
    // The main's own row is kept when its list lacks it, so the next read still finds it there.
    const own: JoinAddress[] = listed.addresses.some(a => sameAddress(a, main.code)) ? [] : [{ host: main.code.host, port: main.code.port, slot: null, cert: main.pem.trim(), machine: main.code.machine }];
    read = { code: main.code, pem: main.pem, systemId: join.systemId!, addresses: [...listed.addresses, ...own], generation: Math.max(main.generation, listed.generation ?? 0) };
  }
  const live = containerManager.getBot(instance.id);
  if (live?.fleetJoin?.code !== startedCode) return;
  const registered = !containerManager.isBotBusy(instance.id) ? await registerOwnCopy(live, read.pem, read.code) : null;
  if (registered) console.warn(`[FleetCopy] ${instance.displayName}: the copy's address could not be added to the main's list: ${registered}`);
  const certError = await writeCertFiles(instance, [read.pem, ...read.addresses.map(a => a.cert)]);
  if (certError) return keep(certError);
  const now = containerManager.getBot(instance.id);
  if (!now?.fleetJoin || now.fleetJoin.code !== startedCode) return;
  const { addressesError: _gone, readFrom: before, ...rest } = now.fleetJoin;
  const readFrom = host.ok ? undefined : { host: read.code.host, port: read.code.port, machine: read.code.machine };
  containerManager.updateInstanceFleetJoin(instance.id, {
    ...rest, systemId: rest.systemId ?? read.systemId, addresses: read.addresses, addressesReadAt: Date.now(),
    ...(read.generation === undefined ? {} : { generation: read.generation }), ...(readFrom ? { readFrom } : {}),
  });
  if (readFrom && !(before && sameAddress(before, readFrom))) {
    const differs = sameAddress(readFrom, code) ? 'the join code names another certificate there' : `the join code names ${code.host}:${code.port}`;
    console.log(`[FleetCopy] ${instance.displayName}: the address list was read from ${readFrom.machine} at ${readFrom.host}:${readFrom.port}, the main now; ${differs}`);
  }
}

/** The Database screen's line about a list that was not read from the join code's own machine; null when it was. */
export function listSourceText(join: FleetJoinRecord): string | null {
  if (!join.readFrom) return null;
  const { machine, host, port } = join.readFrom;
  const when = typeof join.addressesReadAt === 'number' ? ` on ${new Date(join.addressesReadAt).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
  if (sameAddress(join.readFrom, join)) {
    return `The list of the databases was last read from ${host}:${port}${when}, which answered as the main with another certificate than the join code names. Join with the current main's join code changes the code.`;
  }
  return `The list of the databases was last read from ${machine} (${host}:${port})${when}, which answered as the main. The join code still names ${join.host}:${join.port}; Join with the current main's join code changes that.`;
}

/** Whether the hourly read is due, from the durable time of the last good read. */
export function refreshDue(join: FleetJoinRecord, now = Date.now()): boolean {
  return !join.addressesReadAt || now - join.addressesReadAt >= REFRESH_EVERY_MS;
}
