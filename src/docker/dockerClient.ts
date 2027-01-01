/**
 * Docker Client Wrapper
 * Uses Docker CLI for cross-platform compatibility
 */

import { execFile, execFileSync, execSync } from 'child_process';
import { startProcess } from './processStart';
import { promisify } from 'util';
import { ContainerInfo, LogEntry } from '../types';
import { createLineHandler, DockerLogFn } from './outputStream';

const execFileAsync = promisify(execFile);

/**
 * Execute a docker command and return stdout
 * Uses execFileSync to avoid shell escaping issues on Windows
 */
function execDocker(args: string[], options: { timeout?: number } = {}): string {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: options.timeout || 30000
    }).trim();
  } catch (error: any) {
    if (error.stderr) {
      throw new Error(`Docker command failed: ${error.stderr.toString()}`);
    }
    throw error;
  }
}

/**
 * Async variant of execDocker; keeps op paths from blocking the event loop.
 */
async function execDockerAsync(args: string[], options: { timeout?: number } = {}): Promise<string> {
  try {
    const { stdout } = await execFileAsync('docker', args, {
      encoding: 'utf8',
      timeout: options.timeout || 30000
    });
    return stdout.trim();
  } catch (error: any) {
    if (error.stderr) {
      throw new Error(`Docker command failed: ${error.stderr.toString()}`);
    }
    throw error;
  }
}

/**
 * Execute a docker command, return true if successful
 */
function execDockerSafe(args: string[], options: { timeout?: number } = {}): boolean {
  try {
    execDocker(args, options);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if Docker daemon is accessible
 */
export async function checkDockerConnection(onError?: (error: unknown) => void): Promise<boolean> {
  try {
    execSync('docker info', { stdio: 'pipe', timeout: 5000 });
    return true;
  } catch (error) {
    if (onError) onError(error);
    else console.error('[Docker] Connection failed:', error);
    return false;
  }
}

/**
 * Check if the docker CLI buildx plugin is available (required to drive BuildKit
 * for Dockerfiles using `RUN --mount=...`). The plugin is bundled in the manager
 * image; this guards hosts/images where it is somehow absent.
 */
export function isBuildxAvailable(): boolean {
  try {
    execSync('docker buildx version', { stdio: 'pipe', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

const BOT_CONTAINER_FORMAT = '{{.ID}}|{{.Names}}|{{.State}}|{{.Status}}|{{.Label "com.docker.compose.project"}}|{{.Label "bot-id"}}|{{.Label "com.docker.compose.service"}}';

function parseBotContainers(output: string): ContainerInfo[] {
  if (!output) return [];
  return output.split('\n').filter(line => line.trim()).map(line => {
    const [id, name, state, status, project, botId, service] = line.split('|');
    return {
      id,
      name,
      state,
      status,
      ports: [],
      ...(project ? { project } : {}),
      ...(botId ? { botId } : {}),
      ...(service ? { service } : {})
    };
  });
}

/**
 * List all bot containers managed by this application; null when docker did
 * not answer, which is evidence of nothing.
 */
export async function listBotContainers(): Promise<ContainerInfo[] | null> {
  try {
    return parseBotContainers(execDocker(['ps', '-a', '--filter', 'label=managed-by=discord-bot-manager', '--format', BOT_CONTAINER_FORMAT]));
  } catch (error) {
    console.error('[Docker] Failed to list containers:', error);
    return null;
  }
}

/** listBotContainers through execDockerAsync: the same listing without blocking; null when docker did not answer. */
export async function listBotContainersAsync(): Promise<ContainerInfo[] | null> {
  try {
    return parseBotContainers(await execDockerAsync(['ps', '-a', '--filter', 'label=managed-by=discord-bot-manager', '--format', BOT_CONTAINER_FORMAT]));
  } catch (error) {
    console.error('[Docker] Failed to list containers:', error);
    return null;
  }
}

/**
 * List containers for a specific bot by bot-id label. Throws when docker does
 * not answer, so a caller never reads an unanswered listing as "none".
 */
export async function listContainersByBotId(botId: string): Promise<ContainerInfo[]> {
  const output = execDocker([
    'ps', '-a',
    '--filter', 'label=managed-by=discord-bot-manager',
    '--filter', `label=bot-id=${botId}`,
    '--format', '{{.ID}}|{{.Names}}|{{.State}}|{{.Status}}'
  ]);

  if (!output) return [];

  return output.split('\n').filter(line => line.trim()).map(line => {
    const [id, name, state, status] = line.split('|');
    return {
      id,
      name,
      state,
      status,
      ports: []
    };
  });
}

/**
 * The bot-id label of every container in a compose project ('' for a container
 * without one). Throws when docker does not answer.
 */
export async function listProjectBotIds(projectName: string): Promise<string[]> {
  const output = await execDockerAsync(
    ['ps', '-a', '--filter', `label=com.docker.compose.project=${projectName}`, '--format', 'bot-id={{.Label "bot-id"}}'],
    { timeout: 10000 }
  );
  return output.split('\n').filter(line => line.trim()).map(line => line.trim().replace(/^bot-id=/, ''));
}

/**
 * Every container that belongs to a compose project, with its project and its
 * bot-id label ('' when it has none). Throws when docker does not answer.
 */
export async function listComposeContainers(): Promise<Array<{ project: string; botId: string; name: string }>> {
  const output = await execDockerAsync(
    ['ps', '-a', '--filter', 'label=com.docker.compose.project', '--format', '{{.Label "com.docker.compose.project"}}\t{{.Label "bot-id"}}\t{{.Names}}'],
    { timeout: 10000 }
  );
  return output.split('\n').filter(line => line.trim()).map(line => {
    const [project, botId, name] = line.split('\t');
    return { project: (project || '').trim(), botId: (botId || '').trim(), name: (name || '').trim() };
  });
}

/**
 * Host ports currently published by any container (`0.0.0.0:18080->...`,
 * `127.0.0.1:18080->...`, `:::18080->...`), keyed to the publishing container
 * names. Used to avoid colliding when auto-assigning a bot's host port in
 * docker mode; the names let a bot's own published ports be excluded.
 */
export function listPublishedHostPorts(): Map<number, string[]> {
  const ports = new Map<number, string[]>();
  try {
    const output = execDocker(['ps', '-a', '--format', '{{.Names}}|{{.Ports}}'], { timeout: 10000 });
    for (const line of output.split('\n')) {
      const sep = line.indexOf('|');
      if (sep < 0) continue;
      const name = line.slice(0, sep);
      for (const m of line.slice(sep + 1).matchAll(/:(\d+)->/g)) {
        const n = parseInt(m[1], 10);
        if (isNaN(n)) continue;
        const names = ports.get(n);
        if (names) names.push(name);
        else ports.set(n, [name]);
      }
    }
  } catch {
    // Best effort; an empty map just means no collision avoidance this round.
  }
  return ports;
}

/**
 * Create a new container for a bot
 */
export async function createBotContainer(
  botId: string,
  imageName: string,
  envVars: Record<string, string> = {},
  dataPath?: string,
  dataTarget: string = '/app/data',
  botName?: string
): Promise<string> {
  const args = [
    'create',
    '--name', `bot-${botId}`,
    '--restart', 'unless-stopped',
    '--memory', '512m',
    '--cpus', '0.5',
    '--label', 'managed-by=discord-bot-manager',
    '--label', `bot-id=${botId}`,
    '--label', `bot-name=${botName || ''}`
  ];

  // Add environment variables
  for (const [key, value] of Object.entries(envVars)) {
    args.push('-e', `${key}=${value}`);
  }

  // Add volume binding (target defaults to /app/data; docker-image bots use the
  // image's real data path, e.g. /data for Red-DiscordBot).
  if (dataPath) {
    args.push('-v', `${dataPath}:${dataTarget}`);
  }

  args.push(imageName);

  const containerId = execDocker(args);
  return containerId;
}

/**
 * Start a container and verify it's actually running. Just running
 * `docker start` and exiting on success is a false-positive: containers
 * frequently exit immediately after start (bad command, missing env, port
 * collision) and `docker start` still returns 0 because it succeeded in
 * issuing the start command.
 */
export async function startContainer(containerId: string, verifyTimeoutMs = 5000): Promise<void> {
  execDocker(['start', containerId]);
  const ok = await waitForContainerRunning(containerId, verifyTimeoutMs);
  if (!ok) {
    // Pull the latest state so the error message tells the operator what
    // happened (exited with code N, dead, etc.) rather than just "didn't
    // run". Fall through to the throw if inspect fails too.
    let stateInfo = 'unknown';
    try {
      stateInfo = execDocker(['inspect', '--format', '{{.State.Status}} (exit={{.State.ExitCode}})', containerId]).trim();
    } catch { /* ignore */ }
    throw new Error(`Container ${containerId} did not reach 'running' state within ${verifyTimeoutMs}ms; current state: ${stateInfo}`);
  }
}

/**
 * Poll `docker inspect` until the container state is 'running', or the
 * timeout elapses. Returns true on success, false if the container is in
 * any non-running state (exited, dead, created, etc.) when time runs out.
 *
 * Used after start / compose up to confirm the container actually came
 * up and stayed up rather than crash-looping out of the gate.
 */
export async function waitForContainerRunning(containerId: string, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = execDocker(['inspect', '--format', '{{.State.Status}}', containerId]).trim();
      if (state === 'running') return true;
      // 'exited', 'dead', 'restarting' etc. are terminal-ish; keep polling
      // briefly in case of restart loops, but most failures stay failed.
    } catch { /* container not yet visible to inspect; retry */ }
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
}

/** The container's State.StartedAt, or null when docker did not answer. */
export async function containerStartedAt(containerId: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('docker', ['inspect', '--format', '{{.State.StartedAt}}', containerId], { timeout: 10000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** How long every container must stay up, unrestarted, before a start counts as running. */
export const VERIFY_SETTLE_MS = 3000;

/**
 * Verify every container in a compose project reaches 'running' state
 * within the timeout. Returns { allRunning: boolean, problems: string[] }
 * where problems is a per-container list like
 * `["myapp-worker: exited (Exited (1) 2 seconds ago)"]`.
 *
 * Compose-up reports exit code 0 the moment the API call succeeds, even
 * if a container immediately crashes on init. This is the post-condition
 * check that closes that gap. A container of a service in `completes` may
 * also have exited with 0.
 */
export async function verifyComposeProjectRunning(
  appName: string,
  timeoutMs = 5000,
  settleMs = VERIFY_SETTLE_MS,
  completes: string[] = [],
): Promise<{ allRunning: boolean; problems: string[] }> {
  const deadline = Date.now() + Math.max(timeoutMs, settleMs + 1000);
  let lastProblems: string[] = ['no containers found yet'];
  let settled: { fingerprint: string; since: number } | null = null;
  while (Date.now() < deadline) {
    try {
      const output = execDocker([
        'ps', '-a',
        '--filter', `label=com.docker.compose.project=${appName}`,
        '--format', '{{.Names}}|{{.State}}|{{.Status}}|{{.Label "com.docker.compose.service"}}',
      ]);
      const lines = (output || '').split('\n').map(l => l.trim()).filter(Boolean);
      if (lines.length === 0) {
        lastProblems = ['no containers found in compose project'];
      } else {
        const problems = lines
          .map(l => l.split('|'))
          .filter(([, state, status, service]) => state !== 'running' && !(completes.includes(service) && /^Exited \(0\)/.test(status)))
          .map(([name, state, status]) => `${name}: ${state} (${status})`);
        if (problems.length === 0) {
          // A crash-looping container reads 'running' between restarts, so a
          // start counts only once every container kept its start (restart
          // count and start time) across the settle window.
          const names = lines.map(l => l.split('|')[0]);
          const fingerprint = execDocker(['inspect', '--format', '{{.Name}}|{{.RestartCount}}|{{.State.StartedAt}}', ...names]);
          if (!settled || settled.fingerprint !== fingerprint) settled = { fingerprint, since: Date.now() };
          if (Date.now() - settled.since >= settleMs) return { allRunning: true, problems: [] };
          lastProblems = [`containers running but not yet up for ${Math.round(settleMs / 1000)}s without a restart`];
        } else {
          settled = null;
          lastProblems = problems;
        }
      }
    } catch { settled = null; /* docker call hiccup; retry */ }
    await new Promise(r => setTimeout(r, 200));
  }
  return { allRunning: false, problems: lastProblems };
}

// A stop waits out each container's own stop grace (its compose service's
// stop_grace_period; a bot draining its writes declares one); this bound only
// catches a hung CLI.
export const DOCKER_STOP_CLI_MS = 180_000;

/**
 * Stop a container
 */
export async function stopContainer(containerId: string): Promise<void> {
  await execDockerAsync(['stop', containerId], { timeout: DOCKER_STOP_CLI_MS });
}

/**
 * Remove a container
 */
export async function removeContainer(containerId: string, force = false): Promise<void> {
  const args = ['rm', '-v'];
  if (force) args.push('-f');
  args.push(containerId);
  execDocker(args);
}

/**
 * Split a `docker logs --timestamps` line into docker's stored time and the message;
 * a line without the prefix has no known time (null), never the read time.
 */
export function parseDockerLogLine(line: string): { timestamp: string | null; message: string } {
  const m = line.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})) (.*)$/s);
  return m ? { timestamp: m[1], message: m[2] } : { timestamp: null, message: line };
}

function dockerTimeParts(ts: string): [number, number] | null {
  const m = ts.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/);
  if (!m) return null;
  const ms = Date.parse(m[1] + m[3]);
  return isNaN(ms) ? null : [ms / 1000, Number((m[2] ?? '').padEnd(9, '0'))];
}

export function compareDockerTimes(a: string, b: string): number | null {
  const pa = dockerTimeParts(a);
  const pb = dockerTimeParts(b);
  if (!pa || !pb) return null;
  return pa[0] !== pb[0] ? pa[0] - pb[0] : pa[1] - pb[1];
}

export interface LogTail {
  entries: LogEntry[];
  damaged?: { readable: number; since: string | null };
}

export function damagedLogNotice(
  d: { readable: number; since: string | null },
  o: { restart?: boolean; shown?: { count: number; since: string | null } } = {}
): string {
  const head = "This container's log file has a damaged entry, which a power loss or crash can leave. Docker can't read across it";
  const next = o.restart ? 'Restart the bot from the manager to start a new log file.' : 'A new container starts a new log file.';
  if (d.readable === 0) return `${head}, and no readable entry had been written after it when the manager read the log, so no earlier entry is shown. ${next}`;
  const from = (since: string | null) => (since ? ` (from ${since})` : '');
  const after = `At least ${d.readable === 1 ? '1 entry was' : `${d.readable} entries were`} written after it`;
  const shown = o.shown && o.shown.count < d.readable ? o.shown : null;
  if (!shown) return `${head}, so only entries written after it are shown. ${after}${d.since ? `; the first one read is from ${d.since}` : ''}. ${next}`;
  if (shown.count === 0) return `${head}, so only entries written after it can be read. ${after}, and none of them is among the lines shown. ${next}`;
  const last = shown.count === 1 ? `the last one${from(shown.since)} is` : `the last ${shown.count}${from(shown.since)} are`;
  return `${head}, so only entries written after it can be read. ${after}, and ${last} shown. ${next}`;
}

export interface LogRead { stdout: string; stderr: string }
export type LogReader = (args: string[], maxBuffer: number) => Promise<LogRead>;

// Docker cuts output into entries of at most 16 KiB (moby copier.go defaultBufSize), plus the stamp and newline.
const LOG_ENTRY_MAX_BYTES = 16 * 1024 + 64;
export const logReadBuffer = (k: number): number => (k > 0 ? k : 0) * LOG_ENTRY_MAX_BYTES + 1024 * 1024;

async function readDockerLogs(args: string[], maxBuffer: number): Promise<LogRead> {
  try {
    const { stdout, stderr } = await execFileAsync('docker', args, { encoding: 'utf8', timeout: 30000, maxBuffer });
    return { stdout, stderr };
  } catch (error: any) {
    if (error.stderr) throw new Error(`Docker command failed: ${error.stderr.toString()}`);
    throw error;
  }
}

interface RawLine { line: string; stream: 'stdout' | 'stderr' }

const logLines = (output: string): string[] => output.trim().split('\n').filter(line => line.trim());

// A line over 16 KiB is stored as partial entries without newlines, so one printed line carries one stamp per entry.
const LOG_STAMPS = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))(?: |$)/g;
// An empty newest entry prints as a stamp and a space, and the trim leaves the bare stamp.
const BARE_STAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))$/;

const stampOf = (line: string): string | null => parseDockerLogLine(line).timestamp ?? BARE_STAMP.exec(line)?.[1] ?? null;

export const logEntryCount = (e: { timestamp: string | null; message: string }): number =>
  e.timestamp === null ? 1 : e.message.split(`${e.timestamp} `).length;

function mergeStreams(read: LogRead): RawLine[] {
  const chunks = (text: string, stream: RawLine['stream']) => {
    const out: Array<{ time: string | null; lines: RawLine[] }> = [];
    for (const line of logLines(text)) {
      const time = stampOf(line);
      if (time || out.length === 0) out.push({ time, lines: [] });
      out[out.length - 1].lines.push({ line, stream });
    }
    return out;
  };
  const a = chunks(read.stdout, 'stdout');
  const b = chunks(read.stderr, 'stderr');
  const merged: RawLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const ta = a[i]?.time;
    const tb = b[j]?.time;
    const takeB = i >= a.length || (j < b.length && (!tb || (!!ta && (compareDockerTimes(tb, ta) ?? 0) < 0)));
    merged.push(...(takeB ? b[j++] : a[i++]).lines);
  }
  return merged;
}

export const stripLogStamps = (message: string): string => message.replace(LOG_STAMPS, '');

function newestStamp(lines: RawLine[]): string | null {
  let best: string | null = null;
  for (const l of lines) {
    for (const m of l.line.matchAll(LOG_STAMPS)) {
      if (!best || (compareDockerTimes(m[1], best) ?? 0) > 0) best = m[1];
    }
  }
  return best;
}

const isStamped = (l: RawLine): boolean => stampOf(l.line) !== null;

function cleanAgainst(lines: RawLine[], newest: RawLine): boolean {
  const stamped = lines.filter(isStamped);
  if (stamped.some(l => l.stream === newest.stream && l.line.includes(newest.line))) return true;
  if (stamped.length === 0) return false;
  const a = newestStamp(stamped);
  const b = stampOf(newest.line);
  const order = a && b ? compareDockerTimes(a, b) : null;
  return order === null || order >= 0;
}

const toEntry = (l: RawLine): LogEntry => ({ ...parseDockerLogLine(l.line), stream: l.stream });
const stdoutEntries = (lines: RawLine[]): LogEntry[] => lines.filter(l => l.stream === 'stdout').map(toEntry);

export async function readLogTail(container: string, n: number, run: LogReader = readDockerLogs): Promise<LogTail | DockerReadFailure> {
  const read = async (k: number) => mergeStreams(await run(['logs', '--tail', String(k), '--timestamps', container], logReadBuffer(k)));
  try {
    if (!(n > 1)) return { entries: stdoutEntries(await read(n)) };
    let newest = await read(1);
    let full = await read(n);
    if (newest.length === 0 && full.length > 0) {
      newest = await read(1);
      full = await read(n);
    }
    if (newest.length === 0) return full.some(isStamped) ? { entries: [], damaged: { readable: 0, since: null } } : { entries: stdoutEntries(full) };
    const mark = newest.filter(isStamped).pop();
    if (!mark || (full.length > 0 && !full.some(isStamped)) || cleanAgainst(full, mark)) return { entries: stdoutEntries(full) };
    let lo = 1;
    let best = newest;
    let hi = n;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const got = await read(mid);
      if (cleanAgainst(got, mark)) { lo = mid; best = got; } else hi = mid;
    }
    const entries = best.map((l): LogEntry => (BARE_STAMP.test(l.line) ? { timestamp: l.line, message: '', stream: l.stream } : toEntry(l)));
    let since: string | null = null;
    for (const x of entries) if (x.timestamp && (!since || (compareDockerTimes(x.timestamp, since) ?? 0) < 0)) since = x.timestamp;
    return { entries, damaged: { readable: lo, since } };
  } catch (error) {
    return dockerReadFailure(error);
  }
}

/**
 * Get container logs; a failure says whether docker answered that the container is gone.
 */
export async function getContainerLogs(
  containerId: string,
  tail = 100
): Promise<LogTail | DockerReadFailure> {
  return readLogTail(containerId, tail);
}

/**
 * Check if a Docker image exists locally
 */
export async function imageExists(imageName: string): Promise<boolean> {
  try {
    await execDockerAsync(['image', 'inspect', imageName]);
    return true;
  } catch {
    return false;
  }
}

/** Image presence where absence is only docker saying "no such image". */
export async function imageState(imageName: string): Promise<'exists' | 'absent' | 'unknown'> {
  try {
    await execDockerAsync(['image', 'inspect', imageName]);
    return 'exists';
  } catch (err) {
    return String((err as Error)?.message || err).toLowerCase().includes('no such image') ? 'absent' : 'unknown';
  }
}

/**
 * Read an image's declared environment variables (Config.Env) without running it.
 * Returns the raw "KEY=value" lines, or null if the image is absent or inspect fails.
 */
export function inspectImageEnv(imageName: string): string[] | null {
  try {
    const out = execDocker(['inspect', '--format', '{{json .Config.Env}}', imageName]);
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed.filter((x: unknown): x is string => typeof x === 'string') : null;
  } catch {
    return null;
  }
}

/**
 * Read an image's declared VOLUME mount points (Config.Volumes). Returns the
 * volume paths (e.g. ['/data']), [] when none are declared, or null when the
 * image is absent or inspect fails.
 */
export function inspectImageVolumes(imageName: string): string[] | null {
  try {
    const out = execDocker(['inspect', '--format', '{{json .Config.Volumes}}', imageName]);
    const parsed = JSON.parse(out);
    return parsed && typeof parsed === 'object' ? Object.keys(parsed) : [];
  } catch {
    return null;
  }
}

/** Remove an image by its exact name, never forced; onRefused gets docker's reason. */
export async function removeImage(imageName: string, onRefused?: (reason: string) => void): Promise<boolean> {
  try {
    await execDockerAsync(['rmi', imageName]);
    return true;
  } catch (err) {
    onRefused?.(dockerErrorText(err));
    return false;
  }
}

/** The names (repository:tag) of the images that carry this label value; null when docker did not answer. */
export async function imagesByLabel(label: string, value: string): Promise<string[] | null> {
  try {
    const output = await execDockerAsync(['images', '--filter', `label=${label}=${value}`, '--format', '{{.Repository}}:{{.Tag}}']);
    return [...new Set(output.split('\n').map(line => line.trim()).filter(name => name && !name.includes('<none>')))];
  } catch (err) {
    console.error(`[Docker] Failed to list the images labelled ${label}=${value}: ${dockerErrorText(err)}`);
    return null;
  }
}

async function labelOf(kind: 'container' | 'image', name: string, label: string): Promise<{ ok: true; value: string | null } | DockerReadFailure> {
  try {
    const out = await execDockerAsync([kind, 'inspect', '-f', `{{index .Config.Labels ${JSON.stringify(label)}}}`, name]);
    return { ok: true, value: out || null };
  } catch (err) {
    return dockerReadFailure(err);
  }
}

/** A label of a container, its image's labels included; null when it has none of that name. */
export function containerLabel(container: string, label: string): Promise<{ ok: true; value: string | null } | DockerReadFailure> {
  return labelOf('container', container, label);
}

/** A label of an image; null when it has none of that name. */
export function imageLabel(image: string, label: string): Promise<{ ok: true; value: string | null } | DockerReadFailure> {
  return labelOf('image', image, label);
}

/** `count`: the restarts by docker's restart policy since the last start by hand, which sets it to 0. `running` is true between two restarts too. */
export interface ContainerRun { restarting: boolean; running: boolean; count: number; startedAt: string }

/** How a container runs, also one that has ended. */
export async function containerRun(container: string): Promise<{ ok: true } & ContainerRun | DockerReadFailure> {
  try {
    const out = await execDockerAsync(['container', 'inspect', '-f', '{{.State.Restarting}} {{.State.Running}} {{.RestartCount}} {{.State.StartedAt}}', container]);
    const [, restarting, running, count, startedAt] = /^(true|false) (true|false) (\d+) (\S+)$/.exec(out) ?? [];
    if (startedAt === undefined) return { error: `docker's answer could not be read: ${out}` };
    return { ok: true, restarting: restarting === 'true', running: running === 'true', count: Number(count), startedAt };
  } catch (err) {
    return dockerReadFailure(err);
  }
}

/** Whether docker is restarting this container now, and how often its restart policy has; `gone` when it has ended or was removed. */
export async function containerRestarts(container: string): Promise<{ ok: true; restarting: boolean; count: number } | DockerReadFailure> {
  const read = await containerRun(container);
  if (!('ok' in read)) return read;
  const { restarting, running, count } = read;
  return restarting || running ? { ok: true, restarting, count } : { gone: true };
}

const BUILD_ERROR_CHARS = 400;
const BUILD_COMMAND_CHARS = 60;

/** What a build's error is cleaned with: `scrub` before it is cut, `scrubCut` where a cut would split a value that `scrub` leaves shown. */
interface BuildScrub { scrub?: (text: string) => string; scrubCut?: (text: string) => string }

/** The text, cleaned when a cut at `at` would split a value: a later cleaning finds only whole ones. */
function safeToCut(text: string, at: number, clean: (text: string) => string): string {
  const cleaned = clean(text);
  return clean(text.slice(0, at)) + clean(text.slice(at)) === cleaned ? text : cleaned;
}

/** A line that quotes a RUN command, with the command cut short: the builder prints it whole, however long it is. */
function withShortCommand(line: string, scrubCut: (text: string) => string): string {
  const cut = (_: string, before: string, whole: string, after: string) => {
    const command = whole.length > BUILD_COMMAND_CHARS ? safeToCut(whole, BUILD_COMMAND_CHARS, scrubCut) : whole;
    return `${before}${command.length > BUILD_COMMAND_CHARS ? `${command.slice(0, BUILD_COMMAND_CHARS)}...` : command}${after}`;
  };
  return line
    .replace(/(process "|The command ')(.*)(" did not complete successfully|' returned a non-zero code)/, cut)
    .replace(/^((?:#\d+ |> )\[[^\]]+\] |Step \d+\/\d+ : )(.*)()$/, cut);
}

/** The last lines a failed build printed, 400 characters at most, without the Dockerfile excerpt BuildKit ends with. */
function lastErrorLines(lines: string[], { scrub = text => text, scrubCut = text => text }: BuildScrub): string {
  const said = lines.filter(line => !/^-{5,}$|^\S*Dockerfile\S*:\d+$|^\d+ \|/i.test(line));
  const text = scrub(said.join('\n')).split('\n').map(line => withShortCommand(line, scrubCut)).join('\n');
  if (text.length <= BUILD_ERROR_CHARS) return text;
  const tail = text.slice(-BUILD_ERROR_CHARS);
  const whole = tail.indexOf('\n');
  if (text[text.length - BUILD_ERROR_CHARS - 1] !== '\n' && whole >= 0) return tail.slice(whole + 1);
  return safeToCut(text, text.length - BUILD_ERROR_CHARS, scrubCut).slice(-BUILD_ERROR_CHARS);
}

/**
 * Build a Docker image from a Dockerfile
 */
export async function buildImage(
  contextPath: string,
  imageName: string,
  onProgress?: DockerLogFn,
  buildArgs?: Record<string, string>,
  dockerfilePath?: string,
  opts: { labels?: Record<string, string> } & BuildScrub = {}
): Promise<void> {
  const args = ['build', '-t', imageName];
  if (dockerfilePath) {
    args.push('-f', dockerfilePath);
  }
  if (buildArgs) {
    for (const [key, value] of Object.entries(buildArgs)) {
      args.push('--build-arg', `${key}=${value}`);
    }
  }
  for (const [key, value] of Object.entries(opts.labels ?? {})) args.push('--label', `${key}=${value}`);
  args.push(contextPath);

  // A build arg's value can be a credential: the log names the arg only.
  const shown = args.map((a, i) => (args[i - 1] === '--build-arg' ? a.replace(/=[\s\S]*$/, '') : a));
  console.log(`[Docker] Building image: docker ${shown.join(' ')}`);

  return new Promise((resolve, reject) => {
    // BuildKit is required for Dockerfiles using `RUN --mount=...`, and needs the
    // buildx CLI plugin (bundled in the manager image). When it's absent, fall
    // back to the legacy builder so plain Dockerfiles still build.
    const env = { ...process.env };
    if (isBuildxAvailable()) {
      env.DOCKER_BUILDKIT = '1';
    }

    const started = startProcess('docker', args, { env });
    if (!started.child) {
      reject(new Error(started.reason));
      return;
    }
    const child = started.child;

    const lastLines: string[] = [];
    const onLine: DockerLogFn = (line, key) => {
      lastLines.push(line);
      if (lastLines.length > 60) lastLines.shift();
      onProgress?.(line, key);
    };
    const out = createLineHandler(onLine);
    const err = createLineHandler(onLine);
    child.stdout?.on('data', out.data);
    child.stderr?.on('data', err.data);

    child.on('close', (code) => {
      out.flush();
      err.flush();
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();

      if (code === 0) {
        console.log(`[Docker] Build completed: ${imageName}`);
        resolve();
      } else {
        const said = lastErrorLines(lastLines, opts);
        reject(new Error(`Docker build failed with exit code ${code}${said ? `: ${said}` : ''}`));
      }
    });

    child.on('error', (err2) => {
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
      reject(err2);
    });
  });
}

/**
 * Pull an image from Docker Hub or other registry
 */
export async function pullImage(
  imageName: string,
  onProgress?: DockerLogFn
): Promise<void> {
  const args = ['pull', imageName];

  console.log(`[Docker] Pulling image: ${imageName}`);

  return new Promise((resolve, reject) => {
    const started = startProcess('docker', args);
    if (!started.child) {
      reject(new Error(started.reason));
      return;
    }
    const child = started.child;

    const out = createLineHandler((line, key) => onProgress?.(line, key));
    const err = createLineHandler((line, key) => onProgress?.(line, key));
    child.stdout?.on('data', out.data);
    child.stderr?.on('data', err.data);

    child.on('close', (code) => {
      out.flush();
      err.flush();
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();

      if (code === 0) {
        console.log(`[Docker] Pull completed: ${imageName}`);
        resolve();
      } else {
        reject(new Error(`Docker pull failed with exit code ${code}`));
      }
    });

    child.on('error', (err2) => {
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
      reject(err2);
    });
  });
}

/** A read docker refused: gone when docker answered that the container or image does not exist, error otherwise. */
export type DockerReadFailure = { gone: true } | { error: string };

function dockerErrorText(error: unknown): string {
  return String((error as any)?.message || error).replace(/^Docker command failed:\s*/, '').trim();
}

function dockerReadFailure(error: unknown): DockerReadFailure {
  const text = dockerErrorText(error);
  return /no such (container|image)/i.test(text) ? { gone: true } : { error: text || 'docker did not answer' };
}

function mbPerUnit(unit: string): number {
  const prefix = unit.charAt(0).toUpperCase();
  return prefix === 'K' ? 1 / 1024 : prefix === 'M' ? 1 : prefix === 'G' ? 1024 : prefix === 'T' ? 1048576 : 1 / 1048576;
}

/**
 * Get container stats (CPU, memory usage); a failure as getContainerLogs.
 */
export async function getContainerStats(containerId: string): Promise<{
  cpuPercent: number;
  memoryUsageMB: number;
  memoryLimitMB: number;
} | DockerReadFailure> {
  try {
    const output = execDocker([
      'stats', '--no-stream',
      '--format', '{{.CPUPerc}}|{{.MemUsage}}',
      containerId
    ]);

    const [cpuStr, memStr] = output.split('|');

    // Parse CPU percentage (e.g., "0.50%")
    const cpuPercent = parseFloat(cpuStr.replace('%', '')) || 0;

    // Parse memory (e.g., "50MiB / 512MiB")
    const memMatch = memStr.match(/([\d.]+)(\w+)\s*\/\s*([\d.]+)(\w+)/);
    let memoryUsageMB = 0;
    let memoryLimitMB = 0;

    if (memMatch) {
      const usage = parseFloat(memMatch[1]);
      const usageUnit = memMatch[2];
      const limit = parseFloat(memMatch[3]);
      const limitUnit = memMatch[4];

      memoryUsageMB = usage * mbPerUnit(usageUnit);
      memoryLimitMB = limit * mbPerUnit(limitUnit);
    }

    return {
      cpuPercent: Math.round(cpuPercent * 100) / 100,
      memoryUsageMB: Math.round(memoryUsageMB * 100) / 100,
      memoryLimitMB: Math.round(memoryLimitMB * 100) / 100
    };
  } catch (error) {
    return dockerReadFailure(error);
  }
}

/**
 * Three-state volume probe: 'absent' only when docker itself says "no such
 * volume"; any other failure is 'unknown', and callers must treat that as
 * unverifiable, never as clean.
 */
export function volumeState(name: string): 'exists' | 'absent' | 'unknown' {
  try {
    execDocker(['volume', 'inspect', name]);
    return 'exists';
  } catch (err) {
    return String((err as Error)?.message || err).toLowerCase().includes('no such volume') ? 'absent' : 'unknown';
  }
}

/**
 * The mounts of a container at `destination`, each `<type> <volume name, or a bind's source path>`. docker container
 * inspect, so a missing name reads as gone and never matches an image or a volume.
 */
export function containerMounts(container: string, destination: string): { ok: true; mounts: string[] } | DockerReadFailure {
  try {
    const out = execDocker(['container', 'inspect', '-f',
      `{{range .Mounts}}{{if eq .Destination ${JSON.stringify(destination)}}}{{.Type}} {{if .Name}}{{.Name}}{{else}}{{.Source}}{{end}}{{println}}{{end}}{{end}}`, container]);
    return { ok: true, mounts: out.split('\n').map(l => l.trim()).filter(Boolean) };
  } catch (err) {
    return dockerReadFailure(err);
  }
}

/**
 * Remove a Docker volume by name. A volume PROVEN absent counts as removed
 * (a retry after a partial teardown must not fail on the step a previous
 * attempt completed), but absence must come from docker saying "no such
 * volume": a daemon that cannot answer reads as failure, or a teardown
 * would report success over a surviving volume.
 */
export function removeVolume(name: string): boolean {
  if (execDockerSafe(['volume', 'rm', name])) return true;
  return volumeState(name) === 'absent';
}

/**
 * List volumes belonging to a compose project
 * Docker compose names volumes as {projectName}_{volumeName}. Throws when
 * docker does not answer, so a caller never reads that as "none".
 */
export function listProjectVolumes(projectName: string): string[] {
  const output = execDocker([
    'volume', 'ls',
    '--filter', `name=${projectName}_`,
    '--format', '{{.Name}}'
  ]);
  if (!output) return [];
  // The name filter is a SUBSTRING match, so another project whose name
  // merely contains this one ('musicbot_data' vs project 'bot') leaks into
  // the list - and a caller removes what this returns. Keep exact-prefix
  // matches only; sanitized project names cannot contain an underscore.
  return output.split('\n').filter(line => line.trim())
    .filter(name => name.startsWith(`${projectName}_`));
}

/**
 * Run docker compose up. Defaults to deploying pre-built images (no --build); the
 * manager pre-builds images and rewrites build: -> image: before deploy, and a
 * --build here would mis-resolve relative build contexts against the compose dir.
 */
export async function composeUp(
  composePath: string,
  projectName: string,
  onProgress?: DockerLogFn,
  opts: { build?: boolean; flags?: string[]; services?: string[] } = {}
): Promise<void> {
  const args = opts.services
    ? ['compose', '-f', composePath, '-p', projectName, 'up', '-d', ...(opts.flags ?? []), ...opts.services]
    : ['compose', '-f', composePath, '-p', projectName, 'up', '-d', '--remove-orphans'];
  if (opts.build) args.push('--build');
  const env = { ...process.env };
  if (opts.build && isBuildxAvailable()) {
    env.DOCKER_BUILDKIT = '1';
  }
  return runCompose('up', args, env, projectName, onProgress);
}

/** The image of every service with its variables resolved by compose; null when compose did not answer. */
export async function composeImages(composePath: string, projectName: string): Promise<Record<string, string> | null> {
  try {
    const services = JSON.parse(await execDockerAsync(['compose', '-f', composePath, '-p', projectName, 'config', '--format', 'json'])).services ?? {};
    return Object.fromEntries(Object.entries<{ image?: string }>(services).flatMap(([name, s]) => (s?.image ? [[name, s.image]] : [])));
  } catch {
    return null;
  }
}

/** Pulls the images of the named services; `missing` leaves out one that is on this machine, unless its tag is latest: compose always pulls that one. */
export function composePull(composePath: string, projectName: string, services: string[], missing: boolean, onProgress?: DockerLogFn): Promise<void> {
  return runCompose('pull', ['compose', '-f', composePath, '-p', projectName, 'pull', ...(missing ? ['--policy', 'missing'] : []), ...services], { ...process.env }, projectName, onProgress);
}

function runCompose(what: string, args: string[], env: NodeJS.ProcessEnv, projectName: string, onProgress?: DockerLogFn): Promise<void> {
  console.log(`[Docker] Running: docker ${args.join(' ')}`);

  return new Promise((resolve, reject) => {
    const started = startProcess('docker', args, { env });
    if (!started.child) {
      reject(new Error(started.reason));
      return;
    }
    const child = started.child;

    const lastLines: string[] = [];
    const onLine: DockerLogFn = (line, key) => {
      lastLines.push(line);
      if (lastLines.length > 5) lastLines.shift();
      console.log(`[Compose] ${line}`);
      onProgress?.(line, key);
    };
    const out = createLineHandler(onLine);
    const err = createLineHandler(onLine);
    child.stdout?.on('data', out.data);
    child.stderr?.on('data', err.data);

    child.on('close', (code) => {
      out.flush();
      err.flush();
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();

      if (code === 0) {
        console.log(`[Docker] Compose ${what} completed: ${projectName}`);
        resolve();
      } else {
        reject(new Error(`Docker compose ${what} failed with exit code ${code}${lastLines.length > 0 ? `:\n${lastLines.join('\n')}` : ''}`));
      }
    });

    child.on('error', (err2) => {
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
      reject(err2);
    });
  });
}

/**
 * Run docker compose down
 */
export async function composeDown(
  composePath: string,
  projectName: string
): Promise<void> {
  const args = ['compose', '-f', composePath, '-p', projectName, 'down'];
  await execDockerAsync(args, { timeout: DOCKER_STOP_CLI_MS });
}

/** Stop and remove the named services' containers of a compose project; the project's other containers are left as they are. */
export async function composeRemoveServices(
  composePath: string,
  projectName: string,
  services: string[]
): Promise<void> {
  if (services.length === 0) return;
  await execDockerAsync(['compose', '-f', composePath, '-p', projectName, 'rm', '-s', '-f', ...services], { timeout: DOCKER_STOP_CLI_MS });
}

/**
 * List all containers of a compose project without blocking the event loop.
 * Only the compose project label selects them: docker's name= filter matches
 * substrings and would list another bot's containers. Null when docker does not answer.
 */
export async function listProjectContainers(
  projectName: string
): Promise<Array<{ name: string; state: string; status: string; service: string }> | null> {
  const format = '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Label "com.docker.compose.service"}}';
  let output = '';
  try {
    output = await execDockerAsync(
      ['ps', '-a', '--filter', `label=com.docker.compose.project=${projectName}`, '--format', format],
      { timeout: 10000 }
    );
  } catch {
    return null;
  }
  return output
    .split('\n')
    .filter(line => line.trim())
    .map(line => {
      const [name, state, status, service] = line.split('\t');
      return { name, state: state || 'unknown', status: status || '', service: (service || '').trim() };
    });
}
