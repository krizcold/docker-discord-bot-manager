/**
 * Runs one verb of an app's own console (its capability record's `console`) in the app's running container with
 * `docker exec`, and reads its answer. A body goes on the exec's stdin, never in argv: argv shows in `ps` inside the
 * container and in the daemon's record of the exec. The verbs that change settings print one envelope line,
 * `{"status": <HTTP status or null>, "body": <the route's answer>}` (webui-rework M7 decision 4).
 */
import { startProcess } from '../docker/processStart';
import { feedStdin } from '../docker/childStdin';

export const CONSOLE_STDOUT_MAX = 1024 * 1024;
export const CONSOLE_STDIN_MAX = 64 * 1024;
const STDERR_MAX = 64 * 1024;

export interface ConsoleExit {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The answer passed CONSOLE_STDOUT_MAX and the exec was stopped. */
  capped: boolean;
  startError?: string;
}

export interface ConsoleCall {
  container: string;
  command: string[];
  verb: string[];
  input?: string;
  timeoutMs: number;
  maxStdout?: number;
}

/** The docker argv of one verb; `-i` only when a body goes on stdin. */
export function consoleArgv(call: Pick<ConsoleCall, 'container' | 'command' | 'verb' | 'input'>): string[] {
  return ['exec', ...(call.input !== undefined ? ['-i'] : []), call.container, ...call.command, ...call.verb];
}

/** A word a route puts in a verb's argv: no flag, no control character, so it cannot change what the verb does. */
export function verbWordRefusal(label: string, word: unknown): string | null {
  if (typeof word !== 'string' || word === '') return `${label} is required`;
  if (word.startsWith('-')) return `${label} cannot start with "-"`;
  if (word.length > 512 || /[\u0000-\u001f\u007f]/.test(word)) return `${label} is not a valid name`;
  return null;
}

export function runConsoleVerb(call: ConsoleCall): Promise<ConsoleExit> {
  const max = call.maxStdout ?? CONSOLE_STDOUT_MAX;
  return new Promise(resolve => {
    const started = startProcess('docker', consoleArgv(call));
    if (!started.child) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, capped: false, startError: started.error });
      return;
    }
    const child = started.child;
    const out: Buffer[] = [];
    let outSize = 0;
    let stderr = '';
    let timedOut = false;
    let capped = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, call.timeoutMs);
    const finish = (code: number | null, startError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr, timedOut, capped, ...(startError ? { startError } : {}) });
    };
    child.stdout?.on('data', (d: Buffer | string) => {
      if (capped) return;
      const buf = typeof d === 'string' ? Buffer.from(d) : d;
      outSize += buf.length;
      if (outSize > max) {
        capped = true;
        child.kill('SIGKILL');
        return;
      }
      out.push(buf);
    });
    child.stderr?.on('data', (d: Buffer | string) => {
      stderr += String(d);
      if (stderr.length > STDERR_MAX) stderr = stderr.slice(-STDERR_MAX);
    });
    child.on('error', err => finish(null, err.message));
    child.on('close', code => finish(code));
    feedStdin(child.stdin, call.input);
  });
}

export type ConsoleOutcome =
  | { kind: 'done'; body: Record<string, unknown> }
  | { kind: 'refused'; status: number; error: string }
  | { kind: 'unconfirmed'; error: string }
  | { kind: 'outdated' };

const REFUSED_STATUSES = [400, 404, 409];

function stderrReason(stderr: string): string | null {
  const lines = stderr.split('\n').map(l => l.trim()).filter(Boolean);
  const own = lines.filter(l => l.startsWith('smdb: ')).map(l => l.slice('smdb: '.length));
  return own[own.length - 1] ?? lines[lines.length - 1] ?? null;
}

function lastJsonLine(stdout: string): unknown {
  const lines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
  const line = lines[lines.length - 1];
  if (line === undefined) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** What ended the exec before the verb could answer, or null when the verb ran to its own exit. */
function execFault(exit: ConsoleExit, timeoutMs: number): string | null {
  if (exit.startError) return exit.startError;
  if (exit.capped) return `the bot's answer was larger than ${Math.round(CONSOLE_STDOUT_MAX / 1024)} KiB`;
  if (exit.timedOut) return `the bot did not answer within ${Math.round(timeoutMs / 1000)} s`;
  return null;
}

function outdated(exit: ConsoleExit): boolean {
  return exit.code === 2 && /unknown command/.test(exit.stderr);
}

/**
 * The answer of a verb that prints the envelope (decision 4). `notDone` names the 2xx success answers the verb itself
 * exits non-zero on because nothing it asked for was done; any other 2xx success with a bad exit is can't confirm.
 */
export function readEnvelope(exit: ConsoleExit, timeoutMs: number, notDone?: (body: Record<string, unknown>) => boolean): ConsoleOutcome {
  const fault = execFault(exit, timeoutMs);
  if (fault) return { kind: 'unconfirmed', error: fault };
  if (outdated(exit)) return { kind: 'outdated' };
  const why = stderrReason(exit.stderr);
  const env = lastJsonLine(exit.stdout);
  if (!isObject(env) || !('status' in env)) {
    if (exit.code === 2) return { kind: 'refused', status: 400, error: why ?? 'the bot refused the command' };
    return { kind: 'unconfirmed', error: why ? `the bot gave no answer (${why})` : 'the bot gave no answer' };
  }
  const status = env.status;
  const body = isObject(env.body) ? env.body : null;
  if (typeof status !== 'number') return { kind: 'unconfirmed', error: why ?? 'no whole answer came from the bot' };
  const success = body?.success === true;
  if (status >= 200 && status < 300 && success) {
    if (exit.code === 0) return { kind: 'done', body: body! };
    if (notDone?.(body!)) return { kind: 'refused', status: 409, error: why ?? 'the bot did not do it' };
    const ended = exit.code === null ? 'with no exit code' : `with exit code ${exit.code}`;
    return { kind: 'unconfirmed', error: `the bot answered that it was done, but its command ended ${ended}${why ? ` (${why})` : ''}` };
  }
  const error = typeof body?.error === 'string' && body.error ? body.error : null;
  if (REFUSED_STATUSES.includes(status) && body?.success === false) return { kind: 'refused', status, error: error ?? `the bot refused it (HTTP ${status})` };
  if (status === 202) return { kind: 'unconfirmed', error: error ?? 'the bot could not confirm the change' };
  return { kind: 'unconfirmed', error: `the bot answered HTTP ${status}${error ? `: ${error}` : ''}` };
}

/** The answer of a read verb that prints the route's body alone and exits 0 only for a success. */
export function readBody(exit: ConsoleExit, timeoutMs: number): ConsoleOutcome {
  const fault = execFault(exit, timeoutMs);
  if (fault) return { kind: 'unconfirmed', error: fault };
  if (outdated(exit)) return { kind: 'outdated' };
  let body: unknown;
  try {
    body = JSON.parse(exit.stdout);
  } catch {
    body = undefined;
  }
  if (exit.code === 0 && isObject(body) && body.success !== false) return { kind: 'done', body };
  const error = isObject(body) && typeof body.error === 'string' && body.error ? body.error : stderrReason(exit.stderr);
  return { kind: 'unconfirmed', error: error ? `the bot did not answer the read (${error})` : 'the bot did not answer the read' };
}
