import { describe, expect, it, vi } from 'vitest';

// NM161: what keepOutput keeps of a child that prints more to stderr than the manager holds.
vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm161-out-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import { EventEmitter } from 'events';
import { probeErrorTail, redactSecrets } from '../../src/config/secretText';
import { keepOutput } from '../../src/docker/childOutput';
import { errorLine } from '../../src/instance/backupFiles';
import { clientReason } from '../../src/instance/fleetJoin';
import { hasPsqlStopLine } from '../../src/instance/switchSql';

/** The kept stderr of a child that prints `text` in pieces of `size` characters. */
function kept(text: string, size = text.length): string {
  const child: any = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const out = keepOutput(child);
  for (let i = 0; i < text.length; i += size) child.stderr.emit('data', Buffer.from(text.slice(i, i + size)));
  return { ...out }.stderr;
}
const CUT = /^NOTICE: the manager left out (\d+) characters of this output here$/m;
const notices = (n: number) => Array.from({ length: n }, (_, i) => `NOTICE:  relation "t${i}" already exists, skipping\n`).join('');
const ERROR = 'psql:<stdin>:900: ERROR:  column "x" does not exist';

describe('NM161: the stderr a child\'s output keeps', () => {
  it('up to 12,000 characters are kept whole, in one piece or in many', () => {
    const text = `${notices(400).slice(0, 11_990)}\nthe end..`;
    expect(text).toHaveLength(12_000);
    for (const size of [12_000, 4097, 7]) expect(kept(text, size)).toBe(text);
  });

  it('of more, the first and the last lines are kept whole, with the count of what is left out between them', () => {
    const text = `psql: starting\n${notices(5000)}${ERROR}\n`;
    const want = kept(text);
    const [first, last] = want.split(/NOTICE: the manager left out \d+ characters of this output here\n/);
    expect(first.startsWith('psql: starting\nNOTICE:  relation "t0"')).toBe(true);
    expect(last.endsWith(`${ERROR}\n`)).toBe(true);
    expect(text.startsWith(first)).toBe(true);
    expect(text.endsWith(`\n${last}`)).toBe(true);
    expect(first.length).toBeGreaterThan(7900);
    expect(last.length).toBeGreaterThan(3900);
    // The line break before the marker stands for the one the first part was cut at.
    expect(Number(CUT.exec(want)![1])).toBe(text.length - (first.length - 1) - last.length);
    for (const size of [65_536, 4097, 100]) expect(kept(text, size)).toBe(want);
  });

  it('every reader of a failure\'s reason finds the error psql ended with, and none gives the marker line', () => {
    const text = kept(`${notices(5000)}${ERROR}\n`);
    const where = { host: 'h', port: 1 };
    expect(hasPsqlStopLine(text)).toBe(true);
    expect(errorLine(text)).toBe(ERROR);
    expect(probeErrorTail(text)).toBe(ERROR);
    expect(clientReason({ ok: false, stdout: '', stderr: text }, 1000, where)).toBe(ERROR);
    const quiet = kept(notices(5000));
    expect(quiet).toMatch(CUT);
    expect(errorLine(quiet)).toBe('');
    expect(probeErrorTail(quiet)).toBe('no output');
    expect(clientReason({ ok: false, stdout: '', stderr: quiet }, 1000, where)).toBe('psql failed');
  });

  it('an error at the start is still the reason when 5000 lines follow it', () => {
    expect(errorLine(kept(`FATAL:  the first line\n${'something else\n'.repeat(5000)}`))).toBe('FATAL:  the first line');
  });

  it.each([
    ['lines', '\n'],
    ['one long line', ' '],
  ])('a password at a cut is never kept in part, in %s', (_n, sep) => {
    const secret = 'Zq7wXv93KpLm20Rt';
    const parts = Array.from({ length: secret.length - 3 }, (_, i) => secret.slice(i, i + 4));
    // The last 4000 characters begin 16,000 in and the first 8000 end 8000 in: the password is moved across both.
    for (const cut of [8000, 16_000]) {
      for (let at = cut - secret.length - 2; at <= cut + 2; at++) {
        const word = `${'-'.repeat(9)}${sep}`;
        const before = word.repeat(3000).slice(0, at - 1) + sep;
        const text = (before + secret + sep + word.repeat(3000)).slice(0, 20_000);
        const shown = redactSecrets(kept(text), [secret]);
        expect(shown).toMatch(CUT);
        expect(parts.filter(p => shown.includes(p)), `at ${at}`).toEqual([]);
      }
    }
  });

  it('a line longer than the reach is cut at a blank and marked with dots, so its rest is not read as a line of its own', () => {
    const text = `ERROR:  a long one ${'word '.repeat(3000)}${'x'.repeat(3985)} ${ERROR.slice(0, 13)}`;
    const shown = kept(text);
    const [first, , last] = shown.split('\n');
    expect(first).toMatch(/^ERROR: {2}a long one word .*word\.\.\.$/);
    expect(last.startsWith('...')).toBe(true);
    expect(Number(CUT.exec(shown)![1])).toBe(text.length - (first.length - 3) - (last.length - 3));
    const line = `${'word '.repeat(4000)}${ERROR} ${'y'.repeat(3994 - ERROR.length)}`;
    expect(line.slice(-4000).startsWith(`word ${ERROR}`)).toBe(true);
    expect(kept(line)).toContain(`\n...${ERROR} y`);
    expect(hasPsqlStopLine(kept(line))).toBe(false);
  });

  it('a cut on a line break beyond the reach leaves whole lines without dots', () => {
    const shown = kept(`ERROR:  first\n${'x'.repeat(16_000)}\n${ERROR}\n`);
    expect(shown.split('\n')).toEqual(['ERROR:  first', expect.stringMatching(CUT), ERROR, '']);
    expect(hasPsqlStopLine(shown)).toBe(true);
  });

  it('text with no blank at all is left out and counted', () => {
    expect(kept('x'.repeat(20_000))).toBe('NOTICE: the manager left out 20000 characters of this output here');
  });

  it('what is held does not grow with what the child prints', () => {
    const child: any = new EventEmitter();
    child.stderr = new EventEmitter();
    const out = keepOutput(child);
    const piece = 'a line of the output\n'.repeat(3000);
    for (let i = 0; i < 200; i++) child.stderr.emit('data', piece);
    expect(out.stderr.length).toBeLessThan(12_100);
    expect(out.stderr).toMatch(CUT);
  });
});
