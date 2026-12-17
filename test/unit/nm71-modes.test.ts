import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';

const FILES = ['dbm.sh', 'setup.sh', 'update.sh'];
const NOT_GIT = 'this test must run from a git checkout of the manager';

function git(args: string[], cwd?: string): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    throw new Error(`${NOT_GIT}: git ${args.join(' ')} failed (${r.error?.message ?? (r.stderr || '').trim()})`);
  }
  return r.stdout;
}

describe('NM71 script modes in git', () => {
  // The top level comes from this file's folder, so a copy inside the repo (Stryker's sandbox) still reads the real index.
  const lsFile = process.env.SMDB_TEST_LS_FILES;
  let top: string;
  let listing: string;
  if (lsFile) {
    top = lsFile;
    try {
      listing = readFileSync(lsFile, 'utf8');
    } catch (e) {
      throw new Error(`SMDB_TEST_LS_FILES names ${lsFile}, which cannot be read (${(e as Error).message})`);
    }
  } else {
    top = git(['rev-parse', '--show-toplevel'], __dirname).trim();
    listing = git(['-C', top, 'ls-files', '-s', '--', ...FILES]);
  }
  const listed = new Map<string, string>();
  for (const line of listing.split(/\r?\n/)) {
    const m = /^(\d+) \S+ \d+\t(.+)$/.exec(line);
    if (m) listed.set(m[2], m[1]);
  }

  for (const file of FILES) {
    it(`${file} is mode 100755`, () => {
      const mode = listed.get(file);
      expect(mode, `${file} is not in the git index at ${top}`).toBeDefined();
      expect(mode, `${file} has mode ${mode} in git; fix: git update-index --chmod=+x ${file}`).toBe('100755');
    });
  }
});
