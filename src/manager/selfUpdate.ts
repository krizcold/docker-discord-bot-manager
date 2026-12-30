/**
 * Manager self-update (standalone "docker" mode only).
 *
 * On Yundera/CasaOS the platform updates the manager, so this is gated off there.
 * In docker mode the manager is built from a git clone whose project dir is bind-
 * mounted at /repo. The manager rebuilds itself by: git pull -> `docker compose
 * build` (streamed live) -> a detached one-shot container (the manager's OWN image,
 * which bundles docker-cli-compose) runs `docker compose up -d` to recreate the
 * whole stack (manager + Caddy/Authelia). compose recreates Caddy/Authelia only when
 * their image or compose config changed or another version of compose made them; when Authelia started before its bind-mounted
 * configuration.yml or users_database.yml last changed, the helper also restarts Authelia.
 * Authelia secrets (*_FILE / gitignored) and its named data volume survive the
 * recreate untouched, so users and MFA seeds are preserved. Sessions are not: they
 * live in Authelia's memory, so a restart or recreate of Authelia logs admins out.
 */
import { execFile } from 'child_process';
import { startProcess, execFileGuarded } from '../docker/processStart';
import { logEntryCount, readLogTail, stripLogStamps } from '../docker/dockerClient';
import { randomUUID } from 'crypto';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import { getDeploymentMode } from '../casaos/detector';
import { LOG_CAP_RUN_ARGS } from '../templates/logCaps';
import { redactSecrets } from '../config/secretText';
import { writeFileAtomic } from '../config/storeFile';
import { databaseLaneBlocker } from '../instance/fleetBackup';
import { IMAGE_DAMAGED, IMAGE_KEPT, IMAGE_REBUILD_FAILED, IMAGE_STILL_DAMAGED, IMAGE_UNCHECKED, imageCheckArgs, imageVerdict } from './imageCheck';

const REPO = '/repo';
// Regenerated on every process start; lets the UI tell "server restarted" apart
// from "same server, transient ws drop".
const BOOT_ID = randomUUID();
type Emit = (msg: string, level?: 'info' | 'warning' | 'error' | 'success') => void;

interface SelfInfo {
  project: string;
  service: string;
  hostRepoDir: string;   // compose project working_dir as the HOST daemon sees it
  composeFile: string;   // basename of the compose file used
  image: string;
}

export type UpdateState = 'running' | 'restarting' | 'applied' | 'noop' | 'pending' | 'failed' | 'interrupted' | 'not-applied' | 'unstamped' | 'unknown';

export interface LastUpdate {
  opId: string;
  state: UpdateState;
  target?: string;
  message?: string;
  at: string;
}

export interface UpdateOutcome {
  state: 'applied' | 'noop' | 'pending' | 'failed';
  message: string;
}

export interface ManagerVersion {
  supported: boolean;
  bootId: string;
  reason?: string;
  checked?: boolean;
  fetchError?: string;
  stamped?: boolean;
  buildCommit?: string;
  stackPending?: boolean;
  updateInProgress?: boolean;
  lastUpdate?: LastUpdate | null;
  branch?: string;
  currentCommit?: string;
  repoCommit?: string;
  buildStale?: boolean;
  updateAvailable?: boolean;
  behindBy?: number;
}

/** The in-flight lane a recreate would cut short, named; null when none runs. */
export function updateLaneBlocker(): string | null {
  return databaseLaneBlocker();
}

let updateInProgress = false;
export async function isUpdateInProgress(): Promise<boolean> {
  return updateInProgress || await helperRunning();
}

/** Whether this process runs an update now; synchronous, so a route can check it with no await before it starts one. */
export function updateRunning(): boolean {
  return updateInProgress;
}

const HELPER = 'dbm-self-update';
const DOCKER_READ_MS = 10000;
const IMAGE_CHECK_MS = 5 * 60 * 1000;

/** status 'missing' only when docker confirms the helper does not exist; '' when inspect failed otherwise. */
async function helperState(): Promise<{ status: string; exitCode: number }> {
  try {
    const [status, code] = (await dockerOut(['container', 'inspect', HELPER, '--format', '{{.State.Status}} {{.State.ExitCode}}'])).split(' ');
    return { status, exitCode: Number(code) };
  } catch (err) {
    return { status: /no such (container|object)/i.test(String(err)) ? 'missing' : '', exitCode: NaN };
  }
}

function isLive(status: string): boolean {
  return status === 'running' || status === 'created' || status === 'restarting';
}

async function helperRunning(): Promise<boolean> {
  return isLive((await helperState()).status);
}

const HELPER_LOG_LINES = 60;

/** What the recreate helper printed, compose's errors included: recreateScript puts both streams on standard output. */
async function helperLogs(composeFile: string): Promise<string> {
  return hideEnvValues(await readHelperLogs(), composeFile);
}

async function readHelperLogs(): Promise<string> {
  const read = await readLogTail(HELPER, 1000, async (args, maxBuffer) => {
    const r = await dockerCall(args, { timeout: DOCKER_READ_MS, maxBuffer });
    if (r.status !== 0) throw new Error(r.stderr.trim() || `docker ${args[0]} failed`);
    return { stdout: r.stdout, stderr: r.stderr };
  });
  if ('entries' in read && read.damaged) {
    const out = read.entries.filter((e) => e.stream === 'stdout');
    return [damagedHelperLogText(read.damaged.readable, out.reduce((sum, e) => sum + logEntryCount(e), 0)), ...out.map((e) => stripLogStamps(e.message))].join('\n');
  }
  let lines: string[];
  try { lines = (await dockerOut(['logs', HELPER])).split('\n'); } catch { return ''; }
  if (lines.length <= HELPER_LOG_LINES) return lines.join('\n');
  return [`(the last ${HELPER_LOG_LINES} of the recreate's ${lines.length} lines of output)`, ...lines.slice(-HELPER_LOG_LINES)].join('\n');
}

const RECOVERED_LINE = '[ok] The stack came up after the stale network endpoints were removed.';

async function withRecoveryNote(message: string): Promise<string> {
  const logs = await readHelperLogs();
  if (!logs.split('\n').some((l) => l.trim() === RECOVERED_LINE)) return message;
  return `${message} Docker had kept a stale network endpoint from a removed container, so the update removed it and started the stack again.`;
}

function damagedHelperLogText(readable: number, shown: number): string {
  const head = "The update helper's log file has a damaged entry, which a power loss or crash can leave. Docker can't read across it";
  if (readable === 0) return `${head}, and no readable entry had been written after it when the manager read the log.`;
  const after = `At least ${readable === 1 ? '1 entry was' : `${readable} entries were`} written after it`;
  if (shown === 0) return `${head}, so only output written after it can be read. ${after}, and none of the ones the manager read is on its standard output.`;
  return `${head}, so only output written after it can be read. ${after}; of the ones the manager read, the ${shown} on its standard output ${shown === 1 ? 'follows' : 'follow'}.`;
}

function upHint(composeFile: string): string {
  return `docker compose -f ${composeFile} up -d`;
}

function recreateFailed(composeFile: string, logs: string): string {
  return `The manager was rebuilt but the auto-recreate did not take effect.\n${logs || '(no recreate output)'}\n` +
    `Finish it from the host with:  ${upHint(composeFile)}`;
}

function autheliaRestartFailed(composeFile: string, logs: string): string {
  return `The stack was recreated, but restarting Authelia failed, so its new settings have not applied.\n${logs || '(no recreate output)'}\n` +
    `Restart it from the host with:  docker compose -f ${composeFile} restart authelia`;
}

function buildStamp(): string {
  const stamp = (process.env.MANAGER_BUILD_COMMIT || '').trim();
  return /^[0-9a-f]{40}$/.test(stamp) ? stamp : '';
}

function updateFile(): string {
  return path.join(process.env.DATA_DIR || '/data/data', 'manager-update.json');
}

interface StoredUpdate extends LastUpdate { bootId: string; composeFile?: string; imageId?: string }

function writeUpdate(u: Omit<StoredUpdate, 'bootId'>): void {
  try {
    writeFileAtomic(updateFile(), JSON.stringify({ ...u, bootId: BOOT_ID }));
  } catch (err) {
    console.warn(`[ManagerUpdate] Could not record the update state: ${err}`);
  }
}

function currentOpId(): string | null {
  try { return JSON.parse(fs.readFileSync(updateFile(), 'utf-8'))?.opId ?? null; } catch { return null; }
}

/** The last update; one recorded by an earlier process is judged by this build's stamp. */
export async function readLastUpdate(): Promise<LastUpdate | null> {
  let u: StoredUpdate;
  try { u = JSON.parse(fs.readFileSync(updateFile(), 'utf-8')); } catch { return null; }
  if (!u || typeof u.opId !== 'string' || typeof u.state !== 'string') return null;
  const { bootId, composeFile = 'docker-compose.remote.yml', imageId, ...last } = u;
  const judged = (state: UpdateState, message: string): LastUpdate => {
    const out = { ...last, state, message };
    if (!updateInProgress && currentOpId() === last.opId) writeUpdate({ ...out, composeFile, imageId });
    return out;
  };
  const fromExitedHelper = async (exitCode: number): Promise<LastUpdate | null> => {
    if (exitCode === 3) return judged('failed', autheliaRestartFailed(composeFile, await helperLogs(composeFile)));
    if (exitCode !== 0) return judged('failed', recreateFailed(composeFile, await helperLogs(composeFile)));
    return null;
  };
  if (bootId === BOOT_ID) {
    if (last.state !== 'pending' || updateInProgress) return last;
    const helper = await helperState();
    if (isLive(helper.status)) return last;
    if (helper.status === 'exited' || helper.status === 'dead') {
      const failed = await fromExitedHelper(helper.status === 'dead' ? 1 : helper.exitCode);
      if (failed) return failed;
      let running = '';
      try { running = await dockerOut(['inspect', selfContainerId(), '--format', '{{.Image}}']); } catch { /* compared below */ }
      if (imageId && running === imageId) return judged('applied', await withRecoveryNote('Update applied without a manager restart.'));
      return judged('failed', recreateFailed(composeFile, await helperLogs(composeFile)));
    }
    if (helper.status !== 'missing') return last;
    return judged('unknown', `The recreate helper is gone, so whether the update applied cannot be confirmed; check the stack, or run on the host:  ${upHint(composeFile)}`);
  }
  if (last.state === 'running') {
    return { ...last, state: 'interrupted', message: 'The manager restarted before the update reached the recreate step, so the update did not finish.' };
  }
  if (last.state === 'restarting' || last.state === 'pending') {
    const helper = await helperState();
    if (isLive(helper.status)) return { ...last, state: 'pending', message: "The recreate is still running; when it finishes, the manager's last update shows its outcome." };
    if (helper.status === 'exited' || helper.status === 'dead') {
      const failed = await fromExitedHelper(helper.status === 'dead' ? 1 : helper.exitCode);
      if (failed) return failed;
    }
    const built = buildStamp();
    if (!built) {
      return { ...last, state: 'unstamped', message: 'The manager restarted, but this build carries no commit stamp, so whether the update applied is unknown; run update.sh on the host.' };
    }
    if (built === last.target) return { ...last, state: 'applied', message: await withRecoveryNote(`Updated: the manager runs ${built.slice(0, 7)}.`) };
    return { ...last, state: 'not-applied', message: `The manager restarted, but it runs ${built.slice(0, 7)}, not the update's target ${(last.target || '?').slice(0, 7)}.` };
  }
  return last;
}

const execFileAsync = promisify(execFile);

async function isAncestor(commit: string, head: string): Promise<boolean> {
  try {
    await gitAsync(['merge-base', '--is-ancestor', commit, head]);
    return true;
  } catch {
    return false;
  }
}

/** A git read is killed after 30 s; a call that writes (writes: true) is not, so no killed child leaves the index half written. */
async function gitAsync(args: string[], opts: { writes?: boolean; termAfterMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const bound = opts.termAfterMs ? { timeout: opts.termAfterMs, killSignal: 'SIGTERM' as const } : opts.writes ? {} : { timeout: 30000 };
  const { stdout } = await execFileAsync('git', ['-c', 'safe.directory=*', '-C', REPO, ...args], { encoding: 'utf-8', ...bound, ...(opts.env ? { env: opts.env } : {}) });
  return stdout.trim();
}

function repoText(name: string): string {
  try { return fs.readFileSync(path.join(REPO, name), 'utf-8'); } catch { return ''; }
}

/** The variables a compose file asks its environment or .env for. */
function composeVariables(composeFile: string): Set<string> {
  return new Set([...repoText(composeFile).replace(/\$\$/g, '').matchAll(/\$\{?([A-Za-z_]\w*)/g)].map((m) => m[1]));
}

/** The manager's own HOST_DATA_DIR when .env gives none (a standalone stack started by hand has it only in the shell), else null. */
function ownDataDir(): string | null {
  const inDotenv = /^[ \t]*(?:export[ \t]+)?HOST_DATA_DIR[ \t]*[=:][ \t]*(?![ \t\r\n#]|$|""|'')/m.test(repoText('.env'));
  return inDotenv ? null : process.env.HOST_DATA_DIR || '';
}

/** Compose prefers its environment to .env, and the recreate helper has only .env and ownDataDir(), so every compose call before it reads the file's variables from there too. */
function composeEnv(composeFile: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of composeVariables(composeFile)) {
    if (name !== 'HOST_DATA_DIR' || ownDataDir() === null) delete env[name];
  }
  return env;
}

interface OwnService { build?: unknown; image?: string; environment?: Record<string, unknown> }

/** The manager's own service as the compose file stands now. Throws the reason when the file cannot be read, with the values of .env hidden. */
async function readOwnService(self: SelfInfo): Promise<OwnService | undefined> {
  const r = await dockerCall(['compose', '-p', self.project, '-f', self.composeFile, 'config', '--format', 'json'], { cwd: REPO, timeout: DOCKER_READ_MS, env: composeEnv(self.composeFile) });
  try {
    if (r.status !== 0) throw new Error(r.stderr.trim() || 'docker compose config failed');
    return JSON.parse(r.stdout).services?.[self.service];
  } catch (err) {
    throw new Error(hideEnvValues(String(err instanceof Error ? err.message : err), self.composeFile));
  }
}

/** Why a self-update cannot build this service, or null when it has a build section. */
function noBuildSection(self: SelfInfo, service: OwnService | undefined): string | null {
  if (!service) return `${self.composeFile} has no ${self.service} service, so a self-update cannot rebuild it.`;
  if (service.build) return null;
  return `The ${self.service} service in ${self.composeFile} runs a pulled image (${service.image}) with no build section, so a self-update cannot rebuild it.`;
}

/** The refusal of an update that would start the manager on another data folder than its own, or null. */
function dataDirMoved(self: SelfInfo, service: OwnService | undefined): string | null {
  const own = process.env.HOST_DATA_DIR;
  if (!own) return null;
  const next = service?.environment?.HOST_DATA_DIR;
  if (typeof next !== 'string') return null;
  // compose config prints each $ of a value as $$.
  const given = next.replace(/\$\$/g, () => '$');
  const plain = (dir: string) => path.posix.normalize(`${dir.replace(/\\/g, '/')}/`);
  if (plain(given) === plain(own)) return null;
  return `The stack was not rebuilt or recreated: this manager keeps its bots and their data in ${own}, and .env now gives HOST_DATA_DIR as ${given}. A manager started on ${given} would not show those bots.\n` +
    `To keep the folder, set HOST_DATA_DIR in .env back to ${/[$#"`\\]/.test(own) ? `${own}, written in single quotes` : own}, then update again.\n` +
    'To move it (from step 3 when the folder has already been moved):\n' +
    '  1. Stop every bot in the manager, then stop the manager on the host:  docker stop discordbotmanagerapp\n' +
    `  2. Move the folder ${own} to ${given}, which must not exist before the move, and leave a link to it at ${own}: the bots' files are looked up under the old name.\n` +
    `  3. Run on the host:  ${upHint(self.composeFile)}\n` +
    '  4. Start the bots in the manager, then update again.';
}

/** Compose quotes a .env line it cannot parse, so the values of variables the compose file does not name are hidden. */
function hideEnvValues(text: string, composeFile: string): string {
  const named = composeVariables(composeFile);
  const hidden: string[] = [];
  for (const line of repoText('.env').split(/\r?\n/)) {
    const [, name, value] = /^\s*(?:export\s+)?([^=:#]*)[=:](.*)$/.exec(line) ?? [null, '', /^\s*#/.test(line) ? '' : line];
    if (named.has(name.trim())) continue;
    const bare = value.trim().replace(/^["']|["']$/g, '');
    hidden.push(bare, JSON.stringify(bare).slice(1, -1));
  }
  return redactSecrets(text, hidden);
}

/** One docker CLI call off the event loop. A read passes a timeout; a call that changes the stack passes none. */
function dockerCall(args: string[], opts: { timeout?: number; cwd?: string; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFileGuarded('docker', args, { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      const timedOut = !!err && (err as { killed?: boolean }).killed === true;
      resolve({
        status: err ? 1 : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || '') || (timedOut ? `docker ${args[0]} did not answer within ${(opts.timeout || 0) / 1000} s` : err ? err.message : ''),
      });
    });
  });
}

async function dockerOut(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const r = await dockerCall(args, { timeout: DOCKER_READ_MS, ...(env ? { env } : {}) });
  if (r.status !== 0) throw new Error(r.stderr.trim() || `docker ${args[0]} failed`);
  return r.stdout.trim();
}

function isGitRepo(): boolean {
  try { return fs.existsSync(path.join(REPO, '.git')); } catch { return false; }
}

function selfContainerId(): string {
  return process.env.HOSTNAME || 'discordbotmanagerapp';
}

/** Read this container's compose deployment from its own labels (no host config needed). */
async function inspectSelf(): Promise<SelfInfo | null> {
  try {
    const raw = await dockerOut(['inspect', selfContainerId()]);
    const c = JSON.parse(raw)[0];
    const labels = (c?.Config?.Labels || {}) as Record<string, string>;
    const project = labels['com.docker.compose.project'];
    const service = labels['com.docker.compose.service'];
    const hostRepoDir = labels['com.docker.compose.project.working_dir'];
    const configFiles = labels['com.docker.compose.project.config_files'] || '';
    const image = c?.Config?.Image;
    if (!project || !service || !hostRepoDir || !image) return null;
    // basename, separator-agnostic: the label is a Windows path on Docker Desktop and
    // POSIX path.basename (this container is Linux) would not split on backslashes.
    const composeFile = (configFiles.split(',')[0] || 'docker-compose.remote.yml').split(/[\\/]/).pop() || 'docker-compose.remote.yml';
    return { project, service, hostRepoDir, composeFile, image };
  } catch {
    return null;
  }
}

/** Git refuses to merge over the locally-edited (tracked) users_database.yml; keep ours. */
async function preserveLocalUsersDb(): Promise<void> {
  try { await gitAsync(['update-index', '--skip-worktree', 'authelia/users_database.yml'], { writes: true }); } catch { /* best effort */ }
}

const AUTHELIA_FILES = ['configuration.yml', 'users_database.yml'];

/**
 * Why the running Authelia may not have its settings files as they stand, or null when it has them. It reads them only
 * when it starts, so its start time against theirs also shows a change that an earlier, failed update pulled.
 */
async function autheliaBehind(): Promise<string | null> {
  const r = await dockerCall(['inspect', 'authelia', '--format', '{{.State.Running}} {{.State.StartedAt}}'], { timeout: DOCKER_READ_MS });
  if (r.status !== 0 && /no such (container|object)/i.test(r.stderr)) return null;
  const [running, startedAt] = r.stdout.trim().split(' ');
  if (r.status === 0 && running === 'false') return null;
  const started = r.status === 0 ? Date.parse(startedAt) : NaN;
  if (isNaN(started)) return 'Docker did not say when Authelia started';
  for (const name of AUTHELIA_FILES) {
    try {
      if (fs.statSync(path.join(REPO, 'authelia', name)).mtimeMs > started) return 'Authelia started before its settings files last changed';
    } catch { /* no such file to read */ }
  }
  return null;
}

export function recreateScript(project: string, composeFile: string, restartAuthelia: boolean): string {
  const compose = `docker compose -p '${project}' -f '${composeFile}'`;
  const up = `sleep 2; exec 2>&1; ${compose} up -d --remove-orphans || sh ./stack-recover.sh '${project}' '${composeFile}' up -d --remove-orphans`;
  return restartAuthelia ? `${up} && { ${compose} restart authelia || exit 3; }` : up;
}

async function composeHasService(self: SelfInfo, service: string): Promise<boolean> {
  const r = await dockerCall(['compose', '-p', self.project, '-f', self.composeFile, 'config', '--services'], { cwd: REPO, timeout: DOCKER_READ_MS, env: composeEnv(self.composeFile) });
  return r.status === 0 && r.stdout.split('\n').map((l) => l.trim()).includes(service);
}

/** Stream a child process's stdout+stderr to emit(), line by line. */
function streamProc(cmd: string, args: string[], emit: Emit, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = startProcess(cmd, args, { env: process.env, ...opts });
    if (!started.child) return reject(new Error(started.error));
    const child = started.child;
    const onData = (buf: Buffer) => buf.toString().split(/[\r\n]+/).forEach((l) => { if (l.trim()) emit(l); });
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with code ${code}`))));
    child.on('error', reject);
  });
}

const VERSION_TTL_MS = 60000;
let versionCache: ManagerVersion | null = null;
let versionCacheAt = 0;
let versionInFlight: Promise<ManagerVersion> | null = null;

export async function getManagerVersion(): Promise<ManagerVersion> {
  // Never run git while an update is pulling/mutating the repo.
  const live = async () => ({ updateInProgress: await isUpdateInProgress(), lastUpdate: await readLastUpdate() });
  if (updateInProgress) return { ...(versionCache || { supported: true, bootId: BOOT_ID }), ...(await live()) };
  if (versionCache && Date.now() - versionCacheAt < VERSION_TTL_MS) return { ...versionCache, ...(await live()) };
  if (!versionInFlight) {
    versionInFlight = readManagerVersion()
      .then((v) => { versionCache = v; versionCacheAt = Date.now(); return v; })
      .finally(() => { versionInFlight = null; });
  }
  const version = await versionInFlight;
  return { ...version, ...(await live()) };
}

/** Why this manager cannot update itself, or null when it can. */
export async function updateBlocker(): Promise<string | null> {
  if (!isGitRepo()) return 'Self-update needs the repo mounted at /repo (rebuild from docker-compose).';
  const self = await inspectSelf();
  if (!self) return 'Could not read this container\'s compose labels (is it compose-managed?).';
  try {
    return noBuildSection(self, await readOwnService(self));
  } catch (err) {
    return `Could not read the compose file ${self.composeFile}: ${(err as Error).message}`;
  }
}

interface StackContainer { id: string; hash: string; imageId: string; imageRef: string; running: string; composeVersion: string }
interface Stack { want: Map<string, string>; have: Map<string, StackContainer>; changed: Set<string> }

let ownVersion = '';
/** This image's compose version as compose writes it into its label, without a suffix; '' when it could not be read. */
async function ownComposeVersion(): Promise<string> {
  if (!ownVersion) {
    try {
      const printed = await dockerOut(['compose', 'version', '--short']);
      ownVersion = /\d+\.\d+\.\d+/.exec(printed)?.[0] ?? printed;
    } catch { /* read again at the next look */ }
  }
  return ownVersion;
}

/** The config hash that this image's compose computed for each container whose label it cannot compare. */
interface SeenStack { composeVersion: string; containers: Map<string, string> }
let seenStack: SeenStack | null = null;
let seenUnsaved = false;

function seenFile(): string {
  return path.join(process.env.DATA_DIR || '/data/data', 'manager-stack.json');
}

function loadSeen(): SeenStack {
  try {
    const { composeVersion, containers } = JSON.parse(fs.readFileSync(seenFile(), 'utf-8')) ?? {};
    if (typeof composeVersion !== 'string' || !containers || typeof containers !== 'object' || Object.values(containers).some((hash) => typeof hash !== 'string')) {
      throw new Error('it does not hold the hashes of containers');
    }
    return { composeVersion, containers: new Map(Object.entries(containers as Record<string, string>)) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(`[ManagerUpdate] Could not read ${seenFile()}: ${err}. A change of .env or the compose file made before this read may not show as "stack not applied".`);
    }
    return { composeVersion: '', containers: new Map() };
  }
}

function saveSeen(next: SeenStack): void {
  seenStack = next;
  try {
    writeFileAtomic(seenFile(), JSON.stringify({ composeVersion: next.composeVersion, containers: Object.fromEntries(next.containers) }));
    seenUnsaved = false;
  } catch (err) {
    if (!seenUnsaved) console.warn(`[ManagerUpdate] Could not write ${seenFile()}: ${err}. After a restart of the manager, a change of .env or the compose file made before it may not show as "stack not applied".`);
    seenUnsaved = true;
  }
}

/** Compose versions hash the same files differently, and a Windows project folder does not resolve here: such a container is compared with the hash of the first look at it. */
function changedServices(self: SelfInfo, want: Map<string, string>, have: Map<string, StackContainer>, version: string): Set<string> {
  const changed = new Set<string>();
  if (!version) {
    for (const [svc, hash] of want) if (have.has(svc) && have.get(svc)?.hash !== hash) changed.add(svc);
    return changed;
  }
  seenStack ??= loadSeen();
  const before = seenStack.composeVersion === version ? seenStack.containers : new Map<string, string>();
  const containers = new Map<string, string>();
  for (const [svc, c] of have) {
    const hash = want.get(svc);
    const comparable = c.composeVersion === version && self.hostRepoDir.startsWith('/');
    const first = c.hash === hash ? hash : before.get(c.id) ?? hash;
    if (!comparable && first !== undefined) containers.set(c.id, first);
    if (hash !== undefined && c.hash !== hash && (comparable || first !== hash)) changed.add(svc);
  }
  saveSeen({ composeVersion: version, containers });
  return changed;
}

let lastLook: Promise<unknown> = Promise.resolve();
/** One look at a time: each reads and replaces what the one before it remembered. */
function lookAtStack(self: SelfInfo): Promise<Stack | string> {
  const look = lastLook.then(() => readStack(self));
  lastLook = look.catch(() => undefined);
  return look;
}

/** Taken at the start, so a change made before somebody first asks for the version still shows. */
export async function firstStackLook(): Promise<void> {
  let failed: string | null = null;
  try {
    if (await getDeploymentMode() !== 'docker' || !isGitRepo()) return;
    const self = await inspectSelf();
    const stack = self ? await lookAtStack(self) : "the compose labels of the manager's container could not be read";
    if (typeof stack === 'string') failed = stack;
  } catch (err) {
    failed = String(err);
  }
  if (failed) console.warn(`[ManagerUpdate] The manager could not compare its stack with .env and the compose file when it started: ${failed}. A change of either made before the next version check may not show as "stack not applied".`);
}

/**
 * Why `compose up -d` would change the stack, or null when the manager found
 * nothing: every declared service needs a running container whose config did not
 * change and the current id of its image, and Authelia its settings files as
 * they stand. A read that fails counts as a change.
 */
export async function stackNeedsApply(self: SelfInfo): Promise<string | null> {
  const stack = await lookAtStack(self);
  if (typeof stack === 'string') return stack;
  const { want, have, changed } = stack;
  for (const svc of want.keys()) {
    const c = have.get(svc);
    if (!c) return `service ${svc} has no container`;
    if (changed.has(svc)) return `service ${svc} runs an older compose config`;
    if (c.running !== 'true') return `service ${svc} is not running`;
    let current = '';
    try { current = await dockerOut(['image', 'inspect', c.imageRef, '--format', '{{.Id}}']); } catch { return `the image of service ${svc} could not be read`; }
    if (current !== c.imageId) return `service ${svc} runs an older image`;
  }
  return want.has('authelia') ? autheliaBehind() : null;
}

async function readStack(self: SelfInfo): Promise<Stack | string> {
  // The running labels were hashed on the host, where relative binds resolve
  // against hostRepoDir; resolve them the same way here.
  const compose = ['compose', '-p', self.project, '--project-directory', self.hostRepoDir, '-f', `${REPO}/${self.composeFile}`];
  if (fs.existsSync(`${REPO}/.env`)) compose.push('--env-file', `${REPO}/.env`);
  const env = composeEnv(self.composeFile);
  const hashes = await dockerCall([...compose, 'config', '--hash', '*'], { cwd: REPO, timeout: DOCKER_READ_MS, env });
  if (hashes.status !== 0) return 'the stack config could not be read';
  const want = new Map<string, string>();
  for (const line of hashes.stdout.split('\n')) {
    const [svc, hash] = line.trim().split(/\s+/);
    if (svc && hash) want.set(svc, hash);
  }
  if (want.size === 0) return 'the stack config could not be read';
  let ids: string[];
  try {
    ids = (await dockerOut([...compose, 'ps', '-a', '-q'], env)).split('\n').map((l) => l.trim()).filter(Boolean);
  } catch { return 'the stack containers could not be listed'; }
  const have = new Map<string, StackContainer>();
  for (const id of ids) {
    try {
      const [svc, hash, imageId, imageRef, running, composeVersion = ''] = (await dockerOut(['inspect', id, '--format',
        '{{index .Config.Labels "com.docker.compose.service"}} {{index .Config.Labels "com.docker.compose.config-hash"}} {{.Image}} {{.Config.Image}} {{.State.Running}} {{index .Config.Labels "com.docker.compose.version"}}'])).split(' ');
      have.set(svc, { id, hash, imageId, imageRef, running, composeVersion });
    } catch { return 'a stack container could not be inspected'; }
  }
  return { want, have, changed: changedServices(self, want, have, await ownComposeVersion()) };
}

const FETCH_WAIT_MS = 30000;
const FETCH_TERM_MS = 10 * 60 * 1000;
let fetchInFlight: Promise<void> | null = null;

/** The fetch env: an ssh keepalive only when the operator set no ssh command of their own (env or core.sshCommand); an unreadable config adds none. */
async function fetchEnv(): Promise<NodeJS.ProcessEnv | undefined> {
  if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH) return undefined;
  try {
    if (await gitAsync(['config', '--get', 'core.sshCommand'])) return undefined;
  } catch (err) {
    if ((err as { code?: unknown })?.code !== 1) return undefined;
  }
  return { ...process.env, GIT_SSH_COMMAND: 'ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=4' };
}

/** git ends a stalled transfer itself (low-speed limit, ssh keepalive); a fetch past FETCH_TERM_MS gets SIGTERM, on which git removes its lock files. A read waits at most FETCH_WAIT_MS ('running') and joins a fetch still running. No fetch starts while an update runs. */
async function fetchUpstream(): Promise<'done' | 'running'> {
  if (!fetchInFlight) {
    if (updateInProgress) throw new Error('an update is running');
    fetchInFlight = (async () => {
      const env = await fetchEnv();
      if (updateInProgress) throw new Error('an update is running');
      await gitAsync(['-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=60', 'fetch', '--quiet'], {
        writes: true,
        termAfterMs: FETCH_TERM_MS,
        ...(env ? { env } : {}),
      });
    })().finally(() => { fetchInFlight = null; });
  }
  const run = fetchInFlight;
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<'running'>((resolve) => { timer = setTimeout(() => resolve('running'), FETCH_WAIT_MS); });
  try {
    return await Promise.race([run.then(() => 'done' as const), waited]);
  } finally {
    clearTimeout(timer);
  }
}

async function readManagerVersion(): Promise<ManagerVersion> {
  if (await getDeploymentMode() !== 'docker') {
    return { supported: false, bootId: BOOT_ID, reason: 'Updates are managed by the platform (Yundera/CasaOS).' };
  }
  if (!isGitRepo()) {
    return { supported: false, bootId: BOOT_ID, reason: 'Self-update needs the repo mounted at /repo (rebuild from docker-compose).' };
  }
  try {
    const branch = await gitAsync(['rev-parse', '--abbrev-ref', 'HEAD']);
    const head = await gitAsync(['rev-parse', 'HEAD']);
    // The image records the commit it was built from (the self-update passes
    // it); a first build by hand records none, and the checkout stands in.
    // Anything but a full sha (a shell that did not expand the argument) counts
    // as none too.
    const built = buildStamp();
    // Stale means behind: a build the checkout cannot fast-forward to (a
    // prebuilt image ahead of the clone, or a commit it never fetched) is not.
    const buildStale = built !== '' && built !== head && await isAncestor(built, head);
    const currentCommit = (built || head).slice(0, 7);
    const stamp = { stamped: built !== '', buildCommit: built };
    const blocker = await updateBlocker();
    if (blocker) return { supported: false, bootId: BOOT_ID, reason: blocker, currentCommit, ...stamp };
    let behindBy = 0;
    let checked = true;
    let fetchError: string | undefined;
    try {
      if (await fetchUpstream() === 'running') {
        checked = false;
        fetchError = `git fetch has run for over ${FETCH_WAIT_MS / 1000} s without finishing`;
      } else {
        behindBy = parseInt(await gitAsync(['rev-list', '--count', 'HEAD..@{u}']) || '0', 10) || 0;
      }
    } catch (err) {
      checked = false;
      const e = err as { stderr?: string; message?: string };
      fetchError = String(e?.stderr || e?.message || err).trim().split('\n')[0] || 'git fetch failed';
    }
    const self = await inspectSelf();
    const stackPending = self ? await stackNeedsApply(self) !== null : true;
    const updateAvailable = behindBy > 0 || buildStale || stackPending;
    return {
      supported: true, bootId: BOOT_ID, branch, currentCommit, repoCommit: head.slice(0, 7), buildStale, updateAvailable, behindBy,
      checked, ...(fetchError ? { fetchError } : {}), ...stamp, stackPending,
    };
  } catch (err) {
    return { supported: false, bootId: BOOT_ID, reason: `Could not read git state: ${err}` };
  }
}

/** Waits for a version read's fetch to settle before the pull; the manager SIGTERMs it at FETCH_TERM_MS, and one still running a minute past that refuses the update. */
async function settleFetch(emit: Emit): Promise<void> {
  const run = fetchInFlight;
  if (!run) return;
  emit('[Update] Waiting for a running git fetch to finish...', 'info');
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), FETCH_TERM_MS + 60000); });
  try {
    if (await Promise.race([run.then(() => 'settled' as const, () => 'settled' as const), late]) === 'late') {
      throw new Error(`Nothing was pulled: a git fetch started by a version check has run for over ${Math.round((FETCH_TERM_MS + 60000) / 60000)} minutes. Check the version again, then update.`);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pull + rebuild + recreate. Streams progress via emit(). RESOLVES with the outcome
 * when nothing needed applying, when the recreate applied without replacing this
 * process, or when the recreate is still running at the deadline; on a real restart
 * this process is replaced before the promise settles, and the next process judges
 * the recorded target against its build stamp. REJECTS on pull/build failure, an
 * image whose files are not whole or could not be checked, a
 * recreate that could not launch, or a recreate that did not take effect.
 * onRestarting(target) fires once the recreate has been launched.
 */
export async function runManagerUpdate(emit: Emit, onRestarting?: (target: string) => void, opId: string = randomUUID()): Promise<UpdateOutcome> {
  updateInProgress = true;
  const record = (state: UpdateState, extra: Partial<StoredUpdate> = {}) =>
    writeUpdate({ opId, state, at: new Date().toISOString(), ...extra });
  record('running');
  try {
    const outcome = await doManagerUpdate(emit, (target, extra) => {
      record('restarting', { target, ...extra });
      onRestarting?.(target);
    }, (target, message, extra) => record('pending', { target, message, ...extra }));
    if (outcome.state !== 'pending') record(outcome.state, { message: outcome.message });
    return outcome;
  } catch (err) {
    record('failed', { message: String((err as Error)?.message || err) });
    throw err;
  } finally {
    // Never runs when the recreate replaces this process, which is fine.
    updateInProgress = false;
    versionCache = null;
  }
}

function noopOutcome(newHead: string, self: SelfInfo): UpdateOutcome {
  const built = buildStamp();
  if (!built) {
    return { state: 'noop', message: `[Update] Every service in the stack already runs its current image, and the manager found no config change to apply (HEAD ${newHead.slice(0, 7)}), but this build carries no commit stamp, so whether it runs HEAD is unknown; run update.sh on the host.` };
  }
  if (built !== newHead) {
    return { state: 'failed', message: `[Update] Nothing was rebuilt: this stack runs a pulled image (${self.image}) built from ${built.slice(0, 7)}, not HEAD ${newHead.slice(0, 7)}.` };
  }
  return { state: 'noop', message: `[Update] Already up to date: HEAD ${newHead.slice(0, 7)}, every service in the stack runs its current image, and the manager found no config change to apply.` };
}

/** Resolves only when the files of the image just built are whole; a damaged one is built once more without the cache. */
async function requireWholeImage(self: SelfInfo, rebuild: () => Promise<void>, emit: Emit): Promise<void> {
  // The compose file as it stands now names the image that was built; the running container can come from another one.
  const named = await dockerCall(['compose', '-p', self.project, '-f', self.composeFile, 'config', '--images', self.service], { cwd: REPO, timeout: DOCKER_READ_MS, env: composeEnv(self.composeFile) });
  const image = named.status === 0 ? named.stdout.trim() : '';
  if (!image) {
    emit(`[Update] The name of the image just built could not be read: ${hideEnvValues(named.stderr.trim(), self.composeFile) || 'docker compose gave none'}`, 'warning');
    throw new Error(`${IMAGE_UNCHECKED} ${IMAGE_KEPT}`);
  }
  const check = async () => {
    const r = await dockerCall(imageCheckArgs(image), { timeout: IMAGE_CHECK_MS });
    const verdict = imageVerdict(r);
    // With no output of docker's own, stderr is node's "Command failed:" and the whole check text.
    const reason = r.stderr.startsWith('Command failed:') ? '' : r.stderr.trim();
    if (!verdict) emit(reason || '[Update] The check of the image just built gave no usable answer.', 'warning');
    return verdict;
  };
  let verdict = await check();
  if (verdict === 'damaged') {
    emit(`[Update] ${IMAGE_DAMAGED}`, 'warning');
    try { await rebuild(); } catch (err) { throw new Error(`${IMAGE_REBUILD_FAILED} (${err instanceof Error ? err.message : err}) ${IMAGE_KEPT}`); }
    verdict = await check();
    if (verdict === 'damaged') throw new Error(`${IMAGE_STILL_DAMAGED} ${IMAGE_KEPT}`);
  }
  if (verdict !== 'whole') throw new Error(`${IMAGE_UNCHECKED} ${IMAGE_KEPT}`);
}

type Recreate = { composeFile: string; imageId: string };

async function doManagerUpdate(
  emit: Emit,
  onRestarting: (target: string, extra: Recreate) => void,
  onPending: (target: string, message: string, extra: Recreate) => void,
): Promise<UpdateOutcome> {
  if (await getDeploymentMode() !== 'docker') throw new Error('Self-update is only available in standalone docker mode.');
  if (!isGitRepo()) throw new Error('Repo not mounted at /repo; cannot self-update.');
  const self = await inspectSelf();
  if (!self) throw new Error('Could not read this container\'s compose labels (is it compose-managed?).');
  if (await helperRunning()) {
    throw new Error(`An earlier recreate (the ${HELPER} container) is still running; wait for it to finish, then check the version again.`);
  }

  await settleFetch(emit);
  emit('[Update] Fetching latest code...', 'info');
  await preserveLocalUsersDb();
  const oldHead = await gitAsync(['rev-parse', 'HEAD']);
  await streamProc('git', ['-c', 'safe.directory=*', '-C', REPO, 'pull', '--ff-only'], emit);
  const newHead = await gitAsync(['rev-parse', 'HEAD']);
  const pulled = await readOwnService(self).catch((err: Error) => {
    throw new Error(`The stack was not rebuilt or recreated: could not read the compose file ${self.composeFile}: ${err.message}`);
  });
  const unbuildable = noBuildSection(self, pulled);
  if (unbuildable) throw new Error(`The stack was not rebuilt or recreated: ${unbuildable}`);
  const moved = dataDirMoved(self, pulled);
  if (moved) throw new Error(moved);

  emit('[Update] Rebuilding the stack images...', 'info');
  const build = (...flags: string[]) => streamProc('docker', ['compose', '-p', self.project, '-f', self.composeFile, 'build', ...flags, '--build-arg', `BUILD_COMMIT=${newHead}`], emit, { cwd: REPO, env: { ...composeEnv(self.composeFile), DOCKER_BUILDKIT: '1' } });
  await build();
  await requireWholeImage(self, () => build('--no-cache'), emit);

  // When HEAD did not move and every service already runs its current image and
  // config, `compose up -d` is a no-op: the process would survive and a blind
  // watchdog would falsely report failure. Finish here instead.
  const newImageId = await dockerOut(['image', 'inspect', self.image, '--format', '{{.Id}}']);
  const runningImageId = () => dockerOut(['inspect', selfContainerId(), '--format', '{{.Image}}']);
  if (oldHead === newHead && newImageId === await runningImageId() && await stackNeedsApply(self) === null) {
    const outcome = noopOutcome(newHead, self);
    if (outcome.state === 'failed') throw new Error(outcome.message);
    emit(outcome.message, 'success');
    return outcome;
  }

  const staleAuthelia = await composeHasService(self, 'authelia') ? await autheliaBehind() : null;
  const laneRefusal = (lane: string) => new Error(`The images were rebuilt, but the stack was not recreated: ${lane}, and a recreate would cut it short. Update again once it ends.`);
  const lane = updateLaneBlocker();
  if (lane) throw laneRefusal(lane);
  emit('[Update] Recreating the stack: the manager restarts, and a terminal open in its container closes; open it again in a few seconds', 'info');
  // A container can't recreate itself in-process, so launch a detached one-shot that
  // runs `compose up -d` after we return. It uses the manager's own image (has compose).
  // The repo is mounted at its OWN host path so compose resolves the relative binds
  // (`.:/repo`, `./authelia`) to real host paths; HOST_DATA_DIR covers the standalone
  // case (none in .env). The same-path trick is Linux-only - on Windows the host path is not
  // a valid Linux mount target, so `docker run` fails at launch and we fall back.
  if (await helperRunning()) throw new Error(`An earlier recreate (the ${HELPER} container) is still running; wait for it to finish, then update again.`);
  await dockerCall(['rm', HELPER]);   // free the name of the exited helper (keeps its logs until now)
  const script = recreateScript(self.project, self.composeFile, staleAuthelia !== null);
  const dataDir = ownDataDir();
  const laneNow = updateLaneBlocker();
  if (laneNow) throw laneRefusal(laneNow);
  const r = await dockerCall([
    'run', '-d', '--name', HELPER, ...LOG_CAP_RUN_ARGS,
    ...(dataDir === null ? [] : ['-e', `HOST_DATA_DIR=${dataDir}`]),
    '-v', '/var/run/docker.sock:/var/run/docker.sock',
    '-v', `${self.hostRepoDir}:${self.hostRepoDir}`,
    '-w', self.hostRepoDir, self.image, 'sh', '-c', script,
  ]);
  if (r.status !== 0) {
    // Most likely a Docker Desktop host-path that didn't round-trip. The rebuild
    // already succeeded, so tell the operator how to finish it by hand.
    throw new Error(
      `Rebuilt OK, but could not launch the auto-recreate (${r.stderr.trim() || 'docker run failed'}). ` +
      `Finish it from the host with:  ${upHint(self.composeFile)}`,
    );
  }
  emit('[Update] Recreate launched - waiting for the manager to restart...', 'info');
  if (staleAuthelia) {
    emit(`[Update] ${staleAuthelia}, so the recreate also restarts Authelia; that logs everyone out. ` +
      `The manager checks only that the restart command succeeds; if the new Authelia settings do not apply, run on the host:  docker compose -f ${self.composeFile} restart authelia`, 'warning');
  }
  onRestarting(newHead, { composeFile: self.composeFile, imageId: newImageId });

  // `docker run -d` reports only the LAUNCH, not the inner `compose up` result. Poll
  // the helper until it exits: a real recreate replaces THIS process mid-poll, so if
  // we survive the helper's success we compare image ids to tell "compose recreated
  // only other services" apart from "recreate did not take effect".
  const failMsg = (logs: string) => recreateFailed(self.composeFile, logs);
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const deadline = Date.now() + 60000;
  let status = '';
  while (Date.now() < deadline) {
    await sleep(3000);
    let exitCode = NaN;
    status = '';
    try {
      const parts = (await dockerOut(['inspect', HELPER, '--format', '{{.State.Status}} {{.State.ExitCode}}'])).split(' ');
      status = parts[0];
      exitCode = Number(parts[1]);
    } catch { continue; }
    if (status !== 'exited') continue;
    if (exitCode === 3) throw new Error(autheliaRestartFailed(self.composeFile, await helperLogs(self.composeFile)));
    if (exitCode !== 0) throw new Error(failMsg(await helperLogs(self.composeFile)));
    await sleep(6000);   // grace tick: a real recreate kills this process during it
    if (await runningImageId() === newImageId) {
      emit('[Update] Applied without a manager restart.', 'success');
      return { state: 'applied', message: await withRecoveryNote('Update applied without a manager restart.') };
    }
    throw new Error(failMsg(await helperLogs(self.composeFile)));
  }
  if (status !== '' && status !== 'exited' && status !== 'dead') {
    const last = (await helperLogs(self.composeFile)).split('\n').filter((l) => l.trim()).pop() ?? 'no output yet';
    const message = `The recreate is still running (${last}); when it finishes, the manager's last update shows its outcome.`;
    emit(`[Update] ${message}`, 'warning');
    onPending(newHead, message, { composeFile: self.composeFile, imageId: newImageId });
    return { state: 'pending', message };
  }
  throw new Error(failMsg(await helperLogs(self.composeFile)));
}
