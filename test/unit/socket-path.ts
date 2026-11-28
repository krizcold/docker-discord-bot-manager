import os from 'os';
import path from 'path';

let seq = 0;

/** A fresh path a test server can listen at as dbm's local socket: a socket file, or a named pipe on Windows. */
export function testSocketPath(tag: string): string {
  seq += 1;
  const name = `${tag}-${process.pid}-${seq}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
}
