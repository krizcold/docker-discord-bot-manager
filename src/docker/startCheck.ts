import { checkDockerConnection } from './dockerClient';

export interface StartCheckOptions {
  tries?: number;
  waitMs?: number;
  check?: (onError: (error: unknown) => void) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  exit?: (code: number) => void;
}

function firstLine(value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : typeof value === 'string' ? value : '';
  return text.split('\n').map(l => l.trim()).find(l => l.length > 0) || '';
}

export function dockerFailReason(error: unknown): string {
  const err = error as any;
  let reason = '';
  if (err && typeof err === 'object') {
    if (typeof err.code === 'string' && err.code) reason = err.code;
    else reason = firstLine(err.stderr) || firstLine(err.message);
  } else {
    reason = firstLine(String(error));
  }
  if (!reason) reason = 'unknown error';
  return reason.length > 200 ? reason.slice(0, 200) + '...' : reason;
}

export async function checkDockerAtStart(opts: StartCheckOptions = {}): Promise<boolean> {
  const tries = opts.tries ?? 6;
  const waitMs = opts.waitMs ?? 5000;
  const check = opts.check ?? ((onError) => checkDockerConnection(onError));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const exit = opts.exit ?? ((code: number) => process.exit(code));

  for (let n = 1; n <= tries; n++) {
    let reason = 'unknown error';
    const ok = await check((error) => { reason = dockerFailReason(error); });
    if (ok) {
      if (n === 1) console.log('[Init] Docker connection OK');
      else console.log(`[Init] Docker connection OK after ${n} tries`);
      return true;
    }
    console.warn(`[Init] Docker did not answer (try ${n} of ${tries}): ${reason}`);
    if (n < tries) await sleep(waitMs);
  }

  console.error('[Init] ERROR: Cannot connect to Docker daemon!');
  console.error('[Init] Mount the Docker socket: -v /var/run/docker.sock:/var/run/docker.sock');
  console.error('[Init] (Docker Desktop exposes the daemon at that path on Windows too).');
  exit(1);
  return false;
}
