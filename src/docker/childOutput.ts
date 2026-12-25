import type { ChildProcess } from 'child_process';

const STDOUT_KEEP = 1_000_000;
const STDERR_KEEP = 8000;

/** What a child prints, collected while it runs: the chunk that reaches 1,000,000 characters of stdout or 8000 of stderr is the last one kept. */
export function keepOutput(child: ChildProcess): { stdout: string; stderr: string } {
  const out = { stdout: '', stderr: '' };
  child.stdout?.on('data', d => { if (out.stdout.length < STDOUT_KEEP) out.stdout += d; });
  child.stderr?.on('data', d => { if (out.stderr.length < STDERR_KEEP) out.stderr += d; });
  return out;
}
