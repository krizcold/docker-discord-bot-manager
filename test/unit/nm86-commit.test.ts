import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// NM86: whether a source's clone holds a commit, asked of a real git repository.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm86-commit-'));
  process.env.DATA_DIR = dir;
  return { dir };
});

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as sourceManager from '../../src/source/sourceManager';

const repo = sourceManager.getSourceRepoPath('src1');
const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf-8' }).trim();

beforeAll(() => {
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'one');
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

it('true for a commit of the clone; false for another commit, a tree, a text that is no commit and a missing clone', async () => {
  const head = git('rev-parse', 'HEAD');
  expect(await sourceManager.sourceHoldsCommit('src1', head)).toBe(true);
  expect(await sourceManager.sourceHoldsCommit('src1', 'e'.repeat(40))).toBe(false);
  expect(await sourceManager.sourceHoldsCommit('src1', git('rev-parse', 'HEAD^{tree}'))).toBe(false);
  expect(await sourceManager.sourceHoldsCommit('src1', 'HEAD')).toBe(false);
  expect(await sourceManager.sourceHoldsCommit('src2', head)).toBe(false);
}, 40_000);

it('a checkout cut halfway to another commit is put back to the commit HEAD names, without the network', async () => {
  fs.writeFileSync(path.join(repo, 'bot.txt'), 'old');
  git('add', '.');
  git('commit', '-q', '-m', 'two');
  const head = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'bot.txt'), 'new');
  fs.writeFileSync(path.join(repo, 'added.txt'), 'new');
  await sourceManager.restoreCheckout('src1');
  expect(fs.readFileSync(path.join(repo, 'bot.txt'), 'utf-8')).toBe('old');
  expect(fs.existsSync(path.join(repo, 'added.txt'))).toBe(false);
  expect(git('rev-parse', 'HEAD')).toBe(head);
  await expect(sourceManager.restoreCheckout('src2')).resolves.toBeUndefined();
}, 40_000);

it('NM92: a checkout that stands behind the newest commit fetched for its branch is put on that commit, without the network', async () => {
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', head);
  fs.writeFileSync(path.join(h.dir, 'sources.json'), JSON.stringify({ sources: { src1: { id: 'src1', url: 'https://example.invalid/x', branch: 'main' } } }));
  git('reset', '-q', '--hard', 'HEAD~1');
  fs.writeFileSync(path.join(repo, 'added.txt'), 'new');
  await sourceManager.restoreCheckout('src1');
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect(fs.readFileSync(path.join(repo, 'bot.txt'), 'utf-8')).toBe('old');
  expect(fs.existsSync(path.join(repo, 'added.txt'))).toBe(false);
}, 40_000);

it.each([['a folder without a clone in it', 'src3'], ['a source without a folder', 'src2']])('NM92: %s is not set to a commit, and the error says that there is no clone', async (_name, id) => {
  fs.mkdirSync(sourceManager.getSourceRepoPath('src3'), { recursive: true });
  // No repository holds this commit, so git changes nothing in one that lies above the temp folder.
  await expect(sourceManager.resetSourceTo(id, 'e'.repeat(40))).rejects.toThrow(/^the source has no clone here$/);
}, 40_000);

it('NM92: a folder without a clone in it is not put on the newest commit of its branch, and the error says that there is no clone', async () => {
  fs.mkdirSync(sourceManager.getSourceRepoPath('src3'), { recursive: true });
  fs.writeFileSync(path.join(h.dir, 'sources.json'), JSON.stringify({ sources: { src3: { id: 'src3', url: 'https://example.invalid/x', branch: 'no-such-branch' } } }));
  await expect(sourceManager.resetSourceToOrigin('src3')).rejects.toThrow(/^the source has no clone here$/);
}, 40_000);

it('a lock file a cut git operation left is removed, and the next reset works; a clone without one is left alone', () => {
  const source = (id: string) => ({ id, url: 'https://example.invalid/x', branch: 'main' });
  fs.writeFileSync(path.join(h.dir, 'sources.json'), JSON.stringify({ sources: { src1: source('src1'), src2: source('src2') } }));
  const lock = path.join(repo, '.git', 'index.lock');
  fs.writeFileSync(lock, '');
  expect(() => execFileSync('git', ['-C', repo, 'reset', '--hard'], { stdio: 'pipe' })).toThrow(/index\.lock/);
  sourceManager.removeLeftGitLocks();
  expect(fs.existsSync(lock)).toBe(false);
  expect(git('reset', '--hard')).toMatch(/^HEAD is now at /);
  expect(() => sourceManager.removeLeftGitLocks()).not.toThrow();
}, 40_000);

it.each([
  ['a tag whose name ends in the 40 characters of a commit', (head: string) => `v${head}`],
  ['a revision that starts with the 40 characters of a commit', (head: string) => `${head}~0`],
])('false for %s, though git finds the commit by it', async (_name, named) => {
  const head = git('rev-parse', 'HEAD');
  git('tag', '-f', `v${head}`);
  expect(git('cat-file', '-t', named(head))).toBe('commit');
  expect(await sourceManager.sourceHoldsCommit('src1', named(head))).toBe(false);
}, 40_000);

/** The folder of a source without a clone, inside a repository of its own that holds bot.txt; `head` is that repository's commit. */
function insideAnother(id: string) {
  const above = sourceManager.getSourceDir(id);
  const folder = sourceManager.getSourceRepoPath(id);
  fs.mkdirSync(folder, { recursive: true });
  const at = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf-8' }).trim();
  at(above, 'init', '-q');
  fs.writeFileSync(path.join(above, 'bot.txt'), 'old');
  at(above, 'add', '.');
  at(above, 'commit', '-q', '-m', 'one');
  const head = at(above, 'rev-parse', 'HEAD');
  expect(at(folder, 'rev-parse', 'HEAD')).toBe(head);
  return { above, folder, head };
}

it('false for a folder without a clone, though a repository above it holds the commit', async () => {
  const { head } = insideAnother('src4');
  expect(await sourceManager.sourceHoldsCommit('src4', head)).toBe(false);
}, 40_000);

it('a folder without a clone is left as it is, and so is the repository above it', async () => {
  const { above, folder } = insideAnother('src5');
  fs.writeFileSync(path.join(above, 'bot.txt'), 'new');
  fs.writeFileSync(path.join(folder, 'added.txt'), 'new');
  await sourceManager.restoreCheckout('src5');
  expect(fs.readFileSync(path.join(above, 'bot.txt'), 'utf-8')).toBe('new');
  expect(fs.existsSync(path.join(folder, 'added.txt'))).toBe(true);
}, 40_000);

/** What the manager's log says while it removes the lock files left in the clone of src1. */
function saidOfLocks(): string[] {
  fs.writeFileSync(path.join(h.dir, 'sources.json'), JSON.stringify({ sources: { src1: { id: 'src1', url: 'https://example.invalid/x', branch: 'main' } } }));
  const said: string[] = [];
  const spies = (['log', 'warn'] as const).map(name => vi.spyOn(console, name).mockImplementation((text: unknown) => { said.push(String(text)); }));
  try {
    sourceManager.removeLeftGitLocks();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return said;
}

it('a clone without a lock file: nothing is logged', () => {
  expect(fs.existsSync(path.join(repo, '.git', 'index.lock'))).toBe(false);
  expect(saidOfLocks()).toEqual([]);
}, 40_000);

it('a lock file that is removed is logged', () => {
  fs.writeFileSync(path.join(repo, '.git', 'index.lock'), '');
  expect(saidOfLocks()).toEqual(['[SourceManager] Source src1: removed the lock file of a git operation that a restart of the manager cut']);
}, 40_000);

it('a lock file that cannot be removed is logged with the reason', () => {
  const lock = path.join(repo, '.git', 'index.lock');
  fs.mkdirSync(lock);
  try {
    let why = '';
    try { fs.rmSync(lock); } catch (err: any) { why = err.message; }
    expect(why).not.toBe('');
    expect(saidOfLocks()).toEqual([`[SourceManager] Source src1: the lock file of a cut git operation could not be removed, so its fetches may fail: ${why}`]);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}, 40_000);
