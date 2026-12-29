import YAML from 'yaml';
import { execFileGuarded } from '../docker/processStart';

/** The definition version of the database services the manager writes; raise it when their command, logging, healthcheck or labels change. */
export const DB_DEFINITION_VERSION = 1;

/** The label that stores the definition version of a database service with no record. */
export const DEFINITION_LABEL = 'dbm.definition-version';

/** The repositories of the database images the manager writes services for. */
export const DB_REPOSITORIES = ['postgres', 'mongo', 'mariadb'] as const;

export const PG_TAG = 'postgres:16-alpine';

/** The tag each database repository's services are written from; the image step pulls it. */
export const DB_TAGS: Record<string, string> = { postgres: PG_TAG, mongo: 'mongo:7', mariadb: 'mariadb:11' };

const ENGINES: Record<string, { name: string; server: string }> = {
  postgres: { name: 'PostgreSQL', server: 'postgres' },
  mongo: { name: 'MongoDB', server: 'mongod' },
  mariadb: { name: 'MariaDB', server: 'mariadbd' },
};

export function engineName(repository: string): string {
  return ENGINES[repository]?.name ?? repository;
}

/** The major version a tag fixes: 16 for postgres:16-alpine; null when the tag names none. */
export function tagMajor(tag: string): string | null {
  return /:(\d+)/.exec(tag)?.[1] ?? null;
}

/** The release series a version belongs to: the first number for PostgreSQL, the first two for MongoDB and MariaDB. */
export function releaseSeries(repository: string, version: string): string {
  const parts = version.split('.');
  return (repository === 'postgres' ? parts.slice(0, 1) : parts.slice(0, 2)).join('.');
}

/** Negative when a is the older version, part by part as numbers (16.9 is older than 16.10). */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const COMPANION_TYPES =new Set(['fleet-database', 'fleet-database-replica', 'database']);
const READ_MS = 15_000;
const PULL_MS = 600_000;

export type CompanionOwner = 'fleetDb' | 'fleetDbReplica' | null;
export interface Companion { key: string; containerName: string; owner: CompanionOwner; image: string }
type Records = { fleetDb?: { containerName: string } | null; fleetDbReplica?: { containerName: string } | null };

export function labelsOf(svc: any): Record<string, string> {
  const labels = svc?.labels;
  if (Array.isArray(labels)) {
    return Object.fromEntries(labels.filter((l: unknown) => typeof l === 'string').map((l: string) => [l.split('=')[0], l.slice(l.indexOf('=') + 1)]));
  }
  if (labels && typeof labels === 'object') return Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, String(v)]));
  return {};
}

/** The database services the manager wrote into a compose: the records' containers, and services labelled as a manager database. */
export function companionServices(compose: any, records: Records): Companion[] {
  const services = compose?.services;
  if (!services || typeof services !== 'object') return [];
  const out: Companion[] = [];
  for (const [key, svc] of Object.entries(services as Record<string, any>)) {
    if (!svc || typeof svc !== 'object') continue;
    const name = typeof svc.container_name === 'string' ? svc.container_name : '';
    const owner: CompanionOwner = name && records.fleetDb?.containerName === name ? 'fleetDb'
      : name && records.fleetDbReplica?.containerName === name ? 'fleetDbReplica' : null;
    const labels = labelsOf(svc);
    const authored = labels['managed-by'] === 'discord-bot-manager' && COMPANION_TYPES.has(labels['service-type'] ?? '');
    if (!owner && !authored) continue;
    out.push({ key, containerName: name || key, owner, image: typeof svc.image === 'string' ? svc.image : '' });
  }
  return out;
}

export function companionServicesOfText(content: string, records: Records): Companion[] {
  try {
    return companionServices(YAML.parseDocument(content).toJSON(), records);
  } catch {
    return [];
  }
}

/** The repository an image reference names, without registry, library prefix, tag or digest: 'postgres' for docker.io/library/postgres:16-alpine. */
export function imageRepository(ref: string): string {
  let name = ref.split('@')[0];
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  if (colon > slash) name = name.slice(0, colon);
  return name.replace(/^docker\.io\//, '').replace(/^library\//, '');
}

export function isDigestRef(ref: string): boolean {
  return /@sha256:[0-9a-f]{64}$/.test(ref);
}

/** The short form the image step's lines show: postgres@sha256: and the first 12 hex digits. */
export function shortDigest(ref: string): string {
  const m = /^(.*@sha256:)([0-9a-f]{12})/.exec(ref);
  return m ? `${m[1]}${m[2]}` : ref;
}

type Run = { ok: true; out: string } | { ok: false; err: string };

function docker(args: string[], timeout = READ_MS): Promise<Run> {
  return new Promise(resolve => {
    execFileGuarded('docker', args, { timeout, encoding: 'utf8' }, (err, stdout, stderr) => {
      const out = typeof stdout === 'string' ? stdout : String((stdout as any)?.stdout ?? stdout ?? '');
      if (err) resolve({ ok: false, err: String(stderr || (err as any)?.stderr || err.message || err).trim() });
      else resolve({ ok: true, out: out.trim() });
    });
  });
}

const gone = (text: string) => /no such (object|container|image)/i.test(text);

export type DigestRead = { digest: string | null } | { gone: true } | { error: string };

/** The repository digest of a local image for its repository: null when it has none (an image loaded from a file). */
export async function imageDigest(ref: string, repository: string): Promise<DigestRead> {
  const r = await docker(['image', 'inspect', '-f', '{{json .RepoDigests}}', ref]);
  if (!r.ok) return gone(r.err) ? { gone: true } : { error: r.err };
  let list: unknown;
  try {
    list = JSON.parse(r.out || 'null');
  } catch {
    return { error: `docker answered ${r.out.slice(0, 80)} for the digests of ${ref}` };
  }
  for (const entry of Array.isArray(list) ? list : []) {
    if (typeof entry !== 'string') continue;
    const [name, hash] = entry.split('@');
    if (hash && /^sha256:[0-9a-f]{64}$/.test(hash) && imageRepository(name) === repository) return { digest: `${repository}@${hash}` };
  }
  return { digest: null };
}

/** The digest of the image a container runs; gone when the container does not exist. */
export async function runningImageDigest(containerName: string, repository: string): Promise<DigestRead> {
  const r = await docker(['container', 'inspect', '-f', '{{.Image}}', containerName]);
  if (!r.ok) return gone(r.err) ? { gone: true } : { error: r.err };
  const id = r.out.split('\n')[0]?.trim();
  if (!id) return { error: `docker named no image for ${containerName}` };
  const read = await imageDigest(id, repository);
  return 'gone' in read ? { digest: null } : read;
}

/** The digest the tag names on this machine, pulled first only when the tag is missing (a missing tag names no build a pull could strip). */
export async function tagDigest(tag: string): Promise<DigestRead> {
  const repository = imageRepository(tag);
  const first = await imageDigest(tag, repository);
  if (!('gone' in first)) return first;
  const pulled = await docker(['pull', tag], PULL_MS);
  if (!pulled.ok) return { error: `could not pull ${tag}: ${pulled.err.split('\n').pop()}` };
  return imageDigest(tag, repository);
}

/** Pulls the tag whether or not it is present; the manager calls it only through dbImage.pullDatabaseTag, which names the pinned databases first. */
export async function pullTag(tag: string): Promise<string | null> {
  const r = await docker(['pull', tag], PULL_MS);
  return r.ok ? null : `could not pull ${tag}: ${r.err.split('\n').pop()}`;
}

/**
 * Gives a pinned digest a name of its own on this machine. On containerd's image store a digest named only through a
 * tag loses that name when the tag moves to another build; a pull by digest makes a name that survives the move.
 */
export async function nameDigest(ref: string): Promise<string | null> {
  const r = await docker(['pull', '-q', ref], PULL_MS);
  return r.ok ? null : `could not pull ${ref}: ${r.err.split('\n').pop()}`;
}

/** Whether a digest reference resolves to a local image: null when docker did not answer. */
export async function digestResolves(ref: string): Promise<boolean | null> {
  const r = await docker(['image', 'inspect', '-f', '{{.Id}}', ref]);
  if (r.ok) return true;
  return gone(r.err) ? false : null;
}

/** `named`: 'pulled' when the digest did not resolve before the pull; `resolved`: whether it resolved when the pull failed. */
export type NameCheck = { named: 'already' | 'pulled' } | { error: string; unanswered?: boolean; resolved?: boolean };

/**
 * Names a digest by a pull by digest. Without `always`, a digest that resolves locally is left as it is. With it, the
 * pull runs anyway: a digest named only through its tag resolves until the tag moves, and docker does not tell the two apart.
 */
export async function ensureDigestNamed(ref: string, opts: { always?: boolean } = {}): Promise<NameCheck> {
  const resolves = await digestResolves(ref);
  if (resolves === null) return { error: `docker did not answer whether ${shortDigest(ref)} is on this machine`, unanswered: true };
  if (resolves && !opts.always) return { named: 'already' };
  const pulled = await nameDigest(ref);
  if (pulled) return { error: pulled, resolved: resolves };
  return { named: resolves ? 'already' : 'pulled' };
}

/** The compose service key the existing container was created under; null when the container is gone or docker did not say. */
export async function containerServiceKey(containerName: string): Promise<string | null> {
  const r = await docker(['container', 'inspect', '-f', '{{index .Config.Labels "com.docker.compose.service"}}', containerName]);
  if (!r.ok) return null;
  const key = r.out.trim();
  return key && key !== '<no value>' ? key : null;
}

/** 'running', 'stopped', 'missing', or null when docker did not answer. */
export async function containerState(containerName: string): Promise<'running' | 'stopped' | 'missing' | null> {
  const r = await docker(['container', 'inspect', '-f', '{{.State.Status}}', containerName]);
  if (!r.ok) return gone(r.err) ? 'missing' : null;
  const s = r.out.trim();
  if (!s) return null;
  return s === 'running' || s === 'restarting' ? 'running' : 'stopped';
}

export type PortRead = { ports: string[] } | { gone: true } | { error: string };

/** The host ports a container publishes for 5432/tcp, from its own definition; gone when the container does not exist. */
export async function publishedPorts(containerName: string): Promise<PortRead> {
  const r = await docker(['container', 'inspect', '-f', '{{json .HostConfig.PortBindings}}', containerName]);
  if (!r.ok) return gone(r.err) ? { gone: true } : { error: r.err || 'docker gave no reason' };
  let bindings: unknown;
  try {
    bindings = JSON.parse(r.out);
  } catch {
    return { error: r.out ? `docker answered ${r.out.slice(0, 80)}` : 'docker answered nothing' };
  }
  if (bindings === null) return { ports: [] };
  if (typeof bindings !== 'object' || Array.isArray(bindings)) return { error: `docker answered ${r.out.slice(0, 80)}` };
  const list = (bindings as Record<string, unknown>)['5432/tcp'];
  const ports = (Array.isArray(list) ? list : []).map((b: any) => String(b?.HostPort ?? '')).filter(Boolean);
  return { ports: [...new Set(ports)].sort() };
}

/** The host ports a compose service publishes for container port 5432. */
export function filePorts(svc: any): string[] {
  const out = new Set<string>();
  for (const p of Array.isArray(svc?.ports) ? svc.ports : []) {
    if (typeof p === 'string' || typeof p === 'number') {
      const m = /^(?:.*:)?([^:]+):5432(?:\/tcp)?$/.exec(String(p));
      if (m) out.add(m[1]);
    } else if (p && typeof p === 'object' && Number(p.target) === 5432 && (p.protocol ?? 'tcp') === 'tcp' && p.published !== undefined) {
      out.add(String(p.published));
    }
  }
  return [...out].sort();
}

async function versionOf(server: string, ref: string): Promise<string | null> {
  const r = await docker(['run', '--rm', '--pull', 'never', '--entrypoint', server, ref, '--version'], 60_000);
  if (!r.ok) return null;
  const m = /(\d+(?:\.\d+)*)/.exec(r.out);
  return m ? m[1] : null;
}

/**
 * The server version of a database image, read from the image's own server binary; null when docker did not answer.
 * With `containerName`, a digest that no longer resolves is read through the image id of that container, when that id
 * is the digest itself (containerd's image store names an image by its index digest).
 */
export async function serverVersion(ref: string, containerName?: string): Promise<string | null> {
  const server = ENGINES[imageRepository(ref)]?.server;
  if (!server) return null;
  const direct = await versionOf(server, ref);
  if (direct !== null || !containerName || !isDigestRef(ref)) return direct;
  const r = await docker(['container', 'inspect', '-f', '{{.Image}}', containerName]);
  const id = r.ok ? r.out.split('\n')[0]?.trim() : '';
  if (!id || id !== ref.slice(ref.indexOf('@') + 1)) return null;
  return versionOf(server, id);
}

/** The command that asks a database server in a container whether it takes connections; null for an engine with none known. */
function readyArgs(containerName: string, repository: string, who: { user?: string; db?: string }): string[] | null {
  if (repository === 'postgres') return ['exec', containerName, 'pg_isready', '-h', '127.0.0.1', ...(who.user ? ['-U', who.user] : []), ...(who.db ? ['-d', who.db] : [])];
  if (repository === 'mongo') return ['exec', containerName, 'mongosh', '--quiet', '--eval', "db.adminCommand('ping').ok"];
  // mariadb-admin ping exits 0 whenever the server runs, an access refusal included.
  if (repository === 'mariadb') return ['exec', containerName, 'mariadb-admin', 'ping', '-h', '127.0.0.1', '--silent'];
  return null;
}

/** Whether the database server answers before readyMs passes; null when the manager has no check for its engine. */
export async function engineReady(containerName: string, repository: string, who: { user?: string; db?: string }, timing: { readyMs: number; pauseMs: number; tryMs?: number }): Promise<boolean | null> {
  const args = readyArgs(containerName, repository, who);
  if (!args) return null;
  const deadline = Date.now() + timing.readyMs;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    const r = await docker(args, Math.max(1, Math.min(timing.tryMs ?? 5000, left)));
    if (r.ok) return true;
    if (deadline - Date.now() <= timing.pauseMs) return false;
    await new Promise(resolve => setTimeout(resolve, timing.pauseMs));
  }
}

export type PinResult = { image: string; pinned: boolean; source: 'record' | 'deployed' | 'running' | 'tag' | 'none'; error?: string };

/**
 * The image a database service is written with: the record's digest; else the digest the deployed compose already
 * names; else the digest of the image the existing container runs; else, only when no container exists, the digest
 * the tag names. With no digest to be had, the tag itself, not pinned: an existing container is never pinned to
 * another build than its own.
 */
export async function resolveCompanionImage(opts: { recorded?: string; deployed?: string; containerName: string; tag: string }): Promise<PinResult> {
  const repository = imageRepository(opts.tag);
  if (opts.recorded && isDigestRef(opts.recorded)) return { image: opts.recorded, pinned: true, source: 'record' };
  if (opts.deployed && isDigestRef(opts.deployed) && imageRepository(opts.deployed) === repository) return { image: opts.deployed, pinned: true, source: 'deployed' };
  const running = await runningImageDigest(opts.containerName, repository);
  if ('digest' in running && running.digest) return named({ image: running.digest, pinned: true, source: 'running' }, opts.containerName);
  if (!('gone' in running)) return { image: opts.tag, pinned: false, source: 'none', ...('error' in running ? { error: running.error } : {}) };
  const fromTag = await tagDigest(opts.tag);
  if ('digest' in fromTag && fromTag.digest) return named({ image: fromTag.digest, pinned: true, source: 'tag' }, opts.containerName);
  return { image: opts.tag, pinned: false, source: 'none', ...('error' in fromTag ? { error: fromTag.error } : {}) };
}

/** A new pin is named by its digest at once, so a later move of its tag cannot strip the name. */
async function named(pin: PinResult, containerName: string): Promise<PinResult> {
  const error = await nameDigest(pin.image);
  if (error) console.warn(unnamedLine(containerName, pin.image, error));
  return pin;
}

export function unnamedLine(containerName: string, image: string, error: string): string {
  return `[Database] The image ${shortDigest(image)} of ${containerName} could not be given a name of its own on this machine (${error}); the manager tries again at its next start and before each pull that would move that tag, and until then a move of the tag by anything else can leave it without a name`;
}

export function noDigestLine(containerName: string, tag: string): string {
  return `[Database] The image of ${containerName} has no registry digest on this machine, so its database container is written with ${tag} and is not pinned`;
}

/** The line for a database service left on its tag: no digest exists, or docker did not answer the read. */
export function unpinnedLine(containerName: string, tag: string, error?: string): string {
  return error
    ? `[Database] The registry digest for ${containerName} could not be read (${error}), so its database container is written with ${tag} and is not pinned`
    : noDigestLine(containerName, tag);
}

/** Renames a compose service key, with every depends_on entry naming it. */
export function renameService(compose: any, from: string, to: string): void {
  const services = compose?.services;
  if (!services || !services[from] || from === to || services[to]) return;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(services)) next[k === from ? to : k] = v;
  for (const svc of Object.values(next) as any[]) {
    if (!svc || typeof svc !== 'object') continue;
    if (Array.isArray(svc.depends_on)) svc.depends_on = svc.depends_on.map((d: unknown) => (d === from ? to : d));
    else if (svc.depends_on && typeof svc.depends_on === 'object' && from in svc.depends_on) {
      svc.depends_on = Object.fromEntries(Object.entries(svc.depends_on).map(([k, v]) => [k === from ? to : k, v]));
    }
  }
  compose.services = next;
}

export function definitionLabel(svc: any): number | undefined {
  const v = labelsOf(svc)[DEFINITION_LABEL];
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export function setDefinitionLabel(svc: any, version: number): void {
  if (Array.isArray(svc.labels)) {
    svc.labels = svc.labels.filter((l: unknown) => !(typeof l === 'string' && l.startsWith(`${DEFINITION_LABEL}=`)));
    svc.labels.push(`${DEFINITION_LABEL}=${version}`);
  } else {
    svc.labels = { ...(svc.labels && typeof svc.labels === 'object' ? svc.labels : {}), [DEFINITION_LABEL]: String(version) };
  }
}

/** A database record leaving use, as a kept set stores it: without the fields that describe one running container. */
export function keptRecord<T extends { restartOwed?: string; definitionVersion?: number; noStart?: true }>(rec: T): T {
  // The same object, not a copy: the ciphertext of a secret whose key was lost follows its record by identity (saveMovingStash).
  delete rec.restartOwed;
  delete rec.definitionVersion;
  delete rec.noStart;
  return rec;
}

export const DEFINITION_REASON = "the manager's database settings changed in this release";
export const REPLICATION_REASON = 'the replication settings';
export const RESERVED_REASON = "the manager's 4 reserved connections";
export const WRITTEN_REASON = 'the database service written for its volume';
export const READ_ONLY_REASON = 'its configuration without the read-only setting';
export const portReason = (port: string, opened: boolean) => `the replication port ${port}, ${opened ? 'opened' : 'closed'}`;

/** `otherReasons`: what the container is recreated for anyway, which also applies the port its file names. */
export function unknownPortLine(containerName: string, error: string, running: boolean, otherReasons?: string): string {
  const head = `[Database] The manager can't confirm the port the database container ${containerName} publishes (${error}), so the replication port is not a reason to restart it`;
  if (otherReasons) return `${head}; its restart to apply ${otherReasons} also applies the port its compose file names`;
  return `${head} and it was ${running ? 'left running' : 'left as it was'}`;
}

export function restartLine(containerName: string, reason: string): string {
  return `[Database] Restarting the database container ${containerName} to apply ${reason}; the bots that use it lose their connection until it answers`;
}
