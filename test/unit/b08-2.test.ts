import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'b08-2-'));
  process.env.DATA_DIR = dir;
  return {
    dir,
    events: [] as string[],
    head: 'a'.repeat(40),
    remote: 'a'.repeat(40),
    fetchGate: null as Promise<void> | null,
    failCopy: false,
  };
});

// A fake git: fetch can be held on a gate, status reports behind when the
// remote moved, and a hard reset moves HEAD to the remote.
vi.mock('simple-git', async () => {
  const nodeFs = await import('fs');
  const nodePath = await import('path');
  const make = () => {
    const client: any = {
      env: () => client,
      clone: async (_url: string, target: string) => {
        nodeFs.mkdirSync(nodePath.join(target, '.git'), { recursive: true });
        nodeFs.writeFileSync(nodePath.join(target, 'index.js'), 'x');
      },
      fetch: async () => {
        h.events.push('fetch-start');
        if (h.fetchGate) await h.fetchGate;
        h.events.push('fetch-end');
      },
      status: async () => ({ behind: h.head === h.remote ? 0 : 1, ahead: 0, files: [] }),
      revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : args[0].includes('origin/') ? h.remote : 'main'),
      raw: async (args: string[]) => { if (args[0] === 'reset') h.head = h.remote; return ''; },
    };
    return client;
  };
  return { default: make, simpleGit: make };
});

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const copyFileSync = (...a: Parameters<typeof real.copyFileSync>) => {
    if (h.failCopy) throw new Error('disk full');
    return real.copyFileSync(...a);
  };
  return { ...real, copyFileSync, default: { ...real, copyFileSync } };
});

import * as fs from 'fs';
import * as path from 'path';
import * as sourceManager from '../../src/source/sourceManager';

beforeEach(() => {
  h.events.length = 0;
  h.fetchGate = null;
  h.failCopy = false;
});

afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
});
let sourceCount = 0;

async function newSource(): Promise<string> {
  const s = await sourceManager.createSource({ url: `https://example.invalid/o/r${++sourceCount}.git`, branch: 'main' });
  return s.id;
}

describe('the per-source checkout lock', () => {
  it('runs two fetches of one source one after the other', async () => {
    const id = await newSource();
    let open!: () => void;
    h.fetchGate = new Promise<void>(r => { open = r; });
    const a = sourceManager.fetchSource(id);
    const b = sourceManager.fetchSource(id);
    await new Promise(r => setTimeout(r, 20));
    open();
    await Promise.all([a, b]);
    expect(h.events).toEqual(['fetch-start', 'fetch-end', 'fetch-start', 'fetch-end']);
  });

  it('holds a fetch off while a build holds the checkout', async () => {
    const id = await newSource();
    let release!: () => void;
    const held = sourceManager.withSourceLock(id, async () => {
      h.events.push('build-start');
      await new Promise<void>(r => { release = r; });
      h.events.push('build-end');
    });
    const f = sourceManager.fetchSource(id);
    await new Promise(r => setTimeout(r, 20));
    release();
    await Promise.all([held, f]);
    expect(h.events).toEqual(['build-start', 'build-end', 'fetch-start', 'fetch-end']);
  });
});

describe('a fetch that moves the checkout', () => {
  it('records the new commit and reports a failed raw copy on its own', async () => {
    const id = await newSource();
    h.remote = 'b'.repeat(40);
    h.failCopy = true;
    const result = await sourceManager.fetchSource(id);
    expect(result.hasUpdates).toBe(true);
    expect(result.copyError).toContain('raw copy');
    expect(result.copyError).toContain('bbbbbbb');
    expect(sourceManager.getSource(id)!.lastCommitHash).toBe('b'.repeat(40));
    expect(await sourceManager.readSourceHead(id)).toBe('b'.repeat(40));
  });

  it.each([
    ['the first 7 characters of the commit it moved to', '0123456789'.repeat(4), '0123456'],
    ['unknown when git does not say the commit', 'no commit', 'unknown'],
  ])('logs %s', async (_what, remote, shown) => {
    const id = await newSource();
    const before = h.head;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      h.remote = remote;
      await sourceManager.fetchSource(id);
      expect(log.mock.calls.map(c => String(c[0])).filter(line => line.includes(id)).at(-1)).toBe(`[SourceManager] Source ${id} updated to ${shown}`);
    } finally {
      log.mockRestore();
      h.head = before;
      h.remote = before;
    }
  });
});

describe('NM92: a fetch that brings nothing new', () => {
  /** Puts a compose with this name in the clone, which the raw and the compose copy take over when they are made. */
  const compose = (id: string, name: string) => fs.writeFileSync(path.join(sourceManager.getSourceRepoPath(id), 'docker-compose.yml'), `name: ${name}\nservices: {}\n`);
  const copied = (id: string) => path.join(sourceManager.getSourceRawPath(id), 'docker-compose.yml');

  it('records the commit a cut fetch left to restoreCheckout, and copies its files', async () => {
    const id = await newSource();
    const recorded = sourceManager.getSource(id)!.lastCommitHash;
    h.remote = 'd'.repeat(40);
    await sourceManager.withSourceLock(id, () => sourceManager.restoreCheckout(id));
    compose(id, 'moved');
    expect(await sourceManager.readSourceHead(id)).toBe('d'.repeat(40));
    expect(sourceManager.getSource(id)!.lastCommitHash).toBe(recorded);
    expect(await sourceManager.fetchSource(id)).toEqual({ hasUpdates: false, behindBy: 0 });
    expect(sourceManager.getSource(id)).toMatchObject({ lastCommitHash: 'd'.repeat(40), composeName: 'moved' });
    expect(fs.readFileSync(copied(id), 'utf-8')).toContain('name: moved');
  });

  it('writes only the time of the check when the recorded commit is the one the clone stands at, and copies nothing', async () => {
    const id = await newSource();
    const { lastChecked: _before, ...record } = sourceManager.getSource(id)!;
    compose(id, 'untracked');
    await new Promise(r => setTimeout(r, 5));
    expect(await sourceManager.fetchSource(id)).toEqual({ hasUpdates: false, behindBy: 0 });
    const { lastChecked, ...after } = sourceManager.getSource(id)!;
    expect(after).toEqual(record);
    expect(lastChecked).not.toBe(_before);
    expect(fs.existsSync(copied(id))).toBe(false);
  });

  it('does not reset the clone, and the log does not say that the source diverged', async () => {
    const id = await newSource();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await sourceManager.fetchSource(id)).toEqual({ hasUpdates: false, behindBy: 0 });
      expect(log.mock.calls.map(c => String(c[0])).filter(line => line.includes(id))).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });
});

describe('the raw copy of a source', () => {
  it('keeps a symlink as a link', async () => {
    const id = await newSource();
    const repo = sourceManager.getSourceRepoPath(id);
    try {
      fs.symlinkSync('index.js', path.join(repo, 'link.js'));
    } catch {
      return; // this host cannot make symlinks (win32 without the privilege); Linux runs the row
    }
    h.remote = 'c'.repeat(40);
    const result = await sourceManager.fetchSource(id);
    expect(result.copyError).toBeUndefined();
    const copied = path.join(sourceManager.getSourceRawPath(id), 'link.js');
    expect(fs.lstatSync(copied).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(copied)).toBe('index.js');
  });
});
