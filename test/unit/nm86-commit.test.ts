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
