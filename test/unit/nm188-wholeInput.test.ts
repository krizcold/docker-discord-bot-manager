// NM188: a command that stops reading before the end of the dump it is fed gives its own exit code, and the rest of the
// dump is read to its end, so the connection to the container is never closed on unread input.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { wholeInput } from '../../src/docker/childStdin';
import { WHOLE } from './whole-input';

const SIZE = 5 * 1024 * 1024;
const hasSh = spawnSync('sh', ['-c', 'echo ok'], { encoding: 'utf8' }).stdout?.trim() === 'ok';
if (!hasSh) console.log('[nm188] skipped: this machine has no sh, so the commands behind wholeInput were not run');

let dir = '';
let file = '';
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm188-'));
  file = path.join(dir, 'x.dump');
  fs.writeFileSync(file, Buffer.alloc(SIZE, 'abcdefghi\n'));
});
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

type Ran = { code: number | null; signal: string | null; stdout: string; sent: number; writeError: string | null };

/** Runs the argument list with the 5 MB file piped into it, as the manager pipes a dump into docker. */
function feed(argv: string[]): Promise<Ran> {
  // The list goes through a script: sh on Windows reads quotes in the arguments a Windows program starts it with.
  const script = path.join(dir, 'run.sh');
  fs.writeFileSync(script, `exec ${argv.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(' ')}\n`);
  return new Promise((resolve, reject) => {
    const child = spawn('sh', [script.replace(/\\/g, '/')]);
    let stdout = '';
    let sent = 0;
    let writeError: string | null = null;
    child.on('error', reject);
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stdin.on('error', err => { writeError = (err as NodeJS.ErrnoException).code ?? err.message; });
    const input = fs.createReadStream(file);
    child.stdin.on('finish', () => { sent = input.bytesRead; });
    child.on('close', (code, signal) => { input.destroy(); resolve({ code, signal, stdout, sent, writeError }); });
    input.pipe(child.stdin);
  });
}

const FED = { signal: null, sent: SIZE, writeError: null };

describe('wholeInput: the argument list', () => {
  it('the command follows a shell script that keeps its exit code and reads the rest of the input', () => {
    expect(wholeInput(['timeout', '-s', 'KILL', '60', 'pg_restore', '-l'])).toEqual([...WHOLE, 'timeout', '-s', 'KILL', '60', 'pg_restore', '-l']);
  });

  it('no argument is changed, joined or quoted, and the list given is left as it was', () => {
    const command = ['a b', `it's "q"`, '$HOME', '', '-c'];
    expect(wholeInput(command)).toEqual([...WHOLE, 'a b', `it's "q"`, '$HOME', '', '-c']);
    expect(command).toEqual(['a b', `it's "q"`, '$HOME', '', '-c']);
  });
});

describe.skipIf(!hasSh)('wholeInput: a real shell fed 5 MB', () => {
  it('without it, a command that reads 10 bytes leaves the writer with an error', async () => {
    const r = await feed(['sh', '-c', 'head -c 10; exit 0']);
    expect(r.writeError).not.toBeNull();
    expect(r.sent).toBe(0);
  });

  it.each([0, 3])('a command that reads 10 bytes and exits %i gives that code and its whole output, and the writer sees no error', async (exit) => {
    const r = await feed(wholeInput(['sh', '-c', `head -c 10; echo end; exit ${exit}`]));
    expect(r).toEqual({ code: exit, stdout: 'abcdefghi\nend\n', ...FED });
  });

  it('a command that a signal ends gives 128 and the number of the signal', async () => {
    const r = await feed(wholeInput(['sh', '-c', 'head -c 10; kill -KILL $$']));
    expect(r).toEqual({ code: 137, stdout: 'abcdefghi\n', ...FED });
  });

  it.each([0, 3])('a command that reads all of it and exits %i is unchanged', async (exit) => {
    const r = await feed(wholeInput(['sh', '-c', `wc -c | tr -d " "; exit ${exit}`]));
    expect(r).toEqual({ code: exit, stdout: `${SIZE}\n`, ...FED });
  });

  it('arguments with spaces, quotes and a dollar sign arrive as they are', async () => {
    const r = await feed(wholeInput(['sh', '-c', 'printf "[%s]" "$@"', 'sh', 'a b', `it's`, '"q"', '$HOME', '$(echo x)', '*', '', 'back`tick']));
    expect(r).toEqual({ code: 0, stdout: `[a b][it's]["q"][$HOME][$(echo x)][*][][back\`tick]`, ...FED });
  });
});
