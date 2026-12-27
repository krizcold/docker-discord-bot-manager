import type { Writable } from 'stream';

/** Writes data to a child's stdin and ends it. A child that exits before reading makes the write fail (EPIPE); that error is ignored here because the child's own exit code reports the failure. */
export function feedStdin(stdin: Writable | null | undefined, data?: string | Buffer): void {
  if (!stdin) return;
  stdin.on('error', () => { /* the child's close or error event reports the outcome */ });
  if (data !== undefined) stdin.write(data);
  stdin.end();
}

/**
 * The command for a container that is fed a whole file on stdin: it runs with its arguments as they are, and its exit
 * code is the answer. What it leaves of the input is read to the end first, because Docker Desktop resets a connection
 * that closes on unread input, and the docker client then exits 1 whatever the command answered.
 */
export function wholeInput(command: string[]): string[] {
  return ['sh', '-c', '"$@"; r=$?; cat >/dev/null; exit $r', 'sh', ...command];
}
