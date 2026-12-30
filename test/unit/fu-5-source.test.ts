import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'fu-5-source-'));
  process.env.DATA_DIR = dir;
  return { dir, failCopy: false, failCompose: false, failClone: false };
});

vi.mock('simple-git', async () => {
  const nodeFs = await import('fs');
  const nodePath = await import('path');
  const make = () => {
    const client: any = {
      env: () => client,
      clone: async (_url: string, target: string) => {
        nodeFs.mkdirSync(nodePath.join(target, '.git'), { recursive: true });
        nodeFs.writeFileSync(nodePath.join(target, 'index.js'), 'x');
        nodeFs.writeFileSync(nodePath.join(target, 'docker-compose.yml'), 'services: {}\n');
        if (h.failClone) throw new Error('fatal: early EOF');
      },
      revparse: async (args: string[]) => (args[0] === 'HEAD' ? 'a'.repeat(40) : 'main'),
      log: async () => ({ latest: { hash: 'a'.repeat(40), message: 'm', date: 'd' } }),
    };
    return client;
  };
  return { default: make, simpleGit: make };
});

vi.mock('fs', async (importOriginal) => {
  const real = (await import('./nm221-steps')).stepsFsMock(await importOriginal<typeof import('fs')>()) as typeof import('fs');
  const copyFileSync = (...a: Parameters<typeof real.copyFileSync>) => {
    if (h.failCopy) throw new Error('disk full');
    return real.copyFileSync(...a);
  };
  const writeFileSync = (...a: Parameters<typeof real.writeFileSync>) => {
    if (h.failCompose && String(a[0]).endsWith('original-compose.yml.tmp')) throw new Error('disk full');
    return real.writeFileSync(...a);
  };
  return { ...real, copyFileSync, writeFileSync, default: { ...real, copyFileSync, writeFileSync } };
});

import * as fs from 'fs';
import * as path from 'path';
import * as sourceManager from '../../src/source/sourceManager';
import { disk, flushedWrite, onPlatform, platformBack, stepsOf } from './nm221-steps';

const sourcesDir = path.join(h.dir, 'sources');
const leftDirs = (): string[] => (fs.existsSync(sourcesDir) ? fs.readdirSync(sourcesDir).filter(n => fs.statSync(path.join(sourcesDir, n)).isDirectory()) : []);

let n = 0;
const url = (): string => `https://example.invalid/o/r${++n}.git`;

beforeEach(() => {
  h.failCopy = false;
  h.failCompose = false;
  h.failClone = false;
  fs.rmSync(sourcesDir, { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('a new source whose copies fail', () => {
  it('leaves no source folder and no registry entry when the raw copy fails, and says which copy failed', async () => {
    h.failCopy = true;
    const u = url();
    await expect(sourceManager.createSource({ url: u, branch: 'main' })).rejects.toThrow(/raw copy/);
    expect(leftDirs()).toEqual([]);
    expect(sourceManager.getAllSources().some(s => s.url === u)).toBe(false);
  });

  it('leaves no source folder and no registry entry when the compose copy fails', async () => {
    h.failCompose = true;
    const u = url();
    await expect(sourceManager.createSource({ url: u, branch: 'main' })).rejects.toThrow(/compose copy/);
    expect(leftDirs()).toEqual([]);
    expect(sourceManager.getAllSources().some(s => s.url === u)).toBe(false);
  });

  it('leaves no half clone behind when the clone fails', async () => {
    h.failClone = true;
    await expect(sourceManager.createSource({ url: url(), branch: 'main' })).rejects.toThrow(/early EOF/);
    expect(leftDirs()).toEqual([]);
  });

  it('registers a source whose copies all succeed, with both copies on disk', async () => {
    const s = await sourceManager.createSource({ url: url(), branch: 'main' });
    expect(sourceManager.getSource(s.id)?.lastCommitHash).toBe('a'.repeat(40));
    expect(fs.existsSync(path.join(sourceManager.getSourceRawPath(s.id), 'index.js'))).toBe(true);
    expect(fs.existsSync(sourceManager.getOriginalComposePath(s.id))).toBe(true);
  });
});

describe('NM221 the compose copy of a source is flushed, and so is the entry of its new folder', () => {
  const flushed = (id: string) => {
    const file = sourceManager.getOriginalComposePath(id);
    const entry = disk.steps.indexOf(`flush folder ${sourcesDir}`);
    expect(entry).toBeGreaterThanOrEqual(0);
    expect(entry).toBeLessThan(disk.steps.indexOf(`rename ${file}`));
    expect(stepsOf(file)).toEqual(flushedWrite(file));
    expect(fs.readFileSync(file, 'utf-8')).toBe('services: {}\n');
  };

  it('when the source is added, and when a fetch clones it again', async () => {
    onPlatform('linux');
    try {
      disk.steps.length = 0;
      const s = await sourceManager.createSource({ url: url(), branch: 'main' });
      flushed(s.id);
      fs.rmSync(sourceManager.getSourceDir(s.id), { recursive: true, force: true });
      disk.steps.length = 0;
      expect(await sourceManager.fetchSource(s.id)).toEqual({ hasUpdates: false, behindBy: 0 });
      flushed(s.id);
    } finally {
      platformBack();
    }
  });
});
