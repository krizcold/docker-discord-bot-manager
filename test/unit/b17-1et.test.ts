import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'b17-1et-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = dir;
  return {
    dir, chmodFaults: new Set<string>(), unlinkFaults: new Set<string>(), writeFaults: new Set<string>(),
    openFaults: new Map<string, string>(), flushFaults: new Map<string, string>(),
    renameFaults: new Map<string, string>(), closeFaults: new Map<string, string>(), fds: new Map<number, string>(), steps: [] as string[],
  };
});

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const nodePath = require('path') as typeof import('path');
  const hit = (set: Set<string>, p: unknown) => typeof p === 'string' && set.has(nodePath.resolve(p));
  const fault = (code: string, p: unknown) => Object.assign(new Error(`${code}: injected, '${p}'`), { code });
  const wrapped = {
    ...real,
    openSync: (p: any, ...rest: any[]) => {
      const at = nodePath.resolve(String(p));
      const code = h.openFaults.get(at);
      if (code) throw fault(code, p);
      const fd = (real.openSync as any)(p, ...rest);
      h.fds.set(fd, at);
      return fd;
    },
    closeSync: (fd: number) => {
      const at = h.fds.get(fd);
      h.fds.delete(fd);
      real.closeSync(fd);
      const code = at && h.closeFaults.get(at);
      if (code) throw fault(code, at);
    },
    // Windows cannot flush a folder, so a folder's flush is only written down.
    fsyncSync: (fd: number) => {
      const at = h.fds.get(fd)!;
      const folder = real.fstatSync(fd).isDirectory();
      h.steps.push(folder ? `flush folder ${at}` : `flush ${at} holding ${real.readFileSync(at, 'utf-8')}`);
      const code = h.flushFaults.get(at);
      if (code) throw fault(code, at);
      if (!folder) real.fsyncSync(fd);
    },
    renameSync: (from: any, to: any) => {
      const code = h.renameFaults.get(nodePath.resolve(String(to)));
      if (code) throw fault(code, to);
      h.steps.push(`rename ${nodePath.resolve(String(to))}`);
      return real.renameSync(from, to);
    },
    chmodSync: (p: any, ...rest: any[]) => {
      if (hit(h.chmodFaults, p)) throw fault('EPERM', p);
      h.steps.push(`chmod ${nodePath.resolve(String(p))}`);
      return (real.chmodSync as any)(p, ...rest);
    },
    unlinkSync: (p: any) => {
      if (hit(h.unlinkFaults, p)) throw fault('EBUSY', p);
      return real.unlinkSync(p);
    },
    writeFileSync: (p: any, data: any, ...rest: any[]) => {
      if (hit(h.writeFaults, p)) {
        (real.writeFileSync as any)(p, String(data).slice(0, 3), ...rest);
        throw fault('ENOSPC', p);
      }
      return (real.writeFileSync as any)(p, data, ...rest);
    },
  };
  return { ...wrapped, default: wrapped };
});

import * as fs from 'fs';
import * as path from 'path';
import { stageFileKeepingOwner, writeFileAtomic, writeFileKeepingOwner } from '../../src/config/storeFile';
import { writePrivateFile } from '../../src/config/fileModes';

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const onPlatform = (value: string) => Object.defineProperty(process, 'platform', { ...realPlatform, value });

afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });
afterEach(() => { Object.defineProperty(process, 'platform', realPlatform); });
beforeEach(() => {
  h.chmodFaults.clear(); h.unlinkFaults.clear(); h.writeFaults.clear(); h.openFaults.clear(); h.flushFaults.clear();
  h.renameFaults.clear(); h.closeFaults.clear(); h.fds.clear();
  h.steps.length = 0;
});

let n = 0;
const caseDir = () => { const d = path.join(h.dir, `case${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };

const writers: Array<[string, (p: string, data: string) => void]> = [
  ['writeFileKeepingOwner', (p, d) => writeFileKeepingOwner(p, d)],
  ['writeFileKeepingOwner with a mode', (p, d) => writeFileKeepingOwner(p, d, 0o600)],
  ['writePrivateFile', writePrivateFile],
  ['writeFileAtomic', (p, d) => writeFileAtomic(p, d)],
  ['writeFileAtomic with a mode', (p, d) => writeFileAtomic(p, d, 0o600)],
];

describe('B17-1et a failed replace removes its tmp file and throws the original error', () => {
  for (const [name, write] of writers) {
    it(`${name}: a rename that throws (a directory at the target) leaves no tmp, the directory unchanged`, () => {
      const target = path.join(caseDir(), '.env');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'inside'), 'kept');
      let thrown: any = null;
      try { write(target, 'TOKEN=secret\n'); } catch (err) { thrown = err; }
      expect(thrown).not.toBeNull();
      expect(['EISDIR', 'EPERM', 'ENOTEMPTY', 'EEXIST']).toContain(thrown.code);
      expect(thrown.syscall).toBe('rename');
      expect(fs.existsSync(`${target}.tmp`)).toBe(false);
      expect(fs.statSync(target).isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(target, 'inside'), 'utf-8')).toBe('kept');
    });

    it(`${name}: a tmp write that fails part way leaves no tmp, the target unchanged`, () => {
      const target = path.join(caseDir(), '.env');
      fs.writeFileSync(target, 'TOKEN=old\n');
      h.writeFaults.add(path.resolve(`${target}.tmp`));
      expect(() => write(target, 'TOKEN=secret\n')).toThrow(/ENOSPC/);
      expect(fs.existsSync(`${target}.tmp`)).toBe(false);
      expect(fs.readFileSync(target, 'utf-8')).toBe('TOKEN=old\n');
    });

    it(`${name}: a write that succeeds leaves no tmp`, () => {
      const target = path.join(caseDir(), '.env');
      fs.writeFileSync(target, 'TOKEN=old\n');
      write(target, 'TOKEN=new\n');
      expect(fs.readFileSync(target, 'utf-8')).toBe('TOKEN=new\n');
      expect(fs.existsSync(`${target}.tmp`)).toBe(false);
    });
  }

  for (const [name, write] of writers.filter(([n]) => n.startsWith('writeFileKeepingOwner') || n === 'writePrivateFile')) {
    it(`${name}: a chmod that fails is logged with [Files] and the write still lands`, () => {
      const target = path.join(caseDir(), '.env');
      fs.writeFileSync(target, 'TOKEN=old\n');
      h.chmodFaults.add(path.resolve(`${target}.tmp`));
      const mode = name === 'writeFileKeepingOwner' ? (fs.statSync(target).mode & 0o7777).toString(8) : '600';
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        write(target, 'TOKEN=secret\n');
        const logged = warns.mock.calls.map(c => c.join(' ')).join('\n');
        expect(logged).toMatch(/^\[Files\] /m);
        expect(logged).toContain(target);
        expect(logged).toContain(`mode ${mode} `);
        expect(logged).toContain('EPERM');
        expect(fs.readFileSync(target, 'utf-8')).toBe('TOKEN=secret\n');
        expect(fs.existsSync(`${target}.tmp`)).toBe(false);
      } finally {
        warns.mockRestore();
      }
    });
  }

  it('a cleanup that fails is logged with [Files] and the original error is still thrown', () => {
    const target = path.join(caseDir(), '.env');
    fs.writeFileSync(target, 'TOKEN=old\n');
    h.writeFaults.add(path.resolve(`${target}.tmp`));
    h.unlinkFaults.add(path.resolve(`${target}.tmp`));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => writePrivateFile(target, 'TOKEN=secret\n')).toThrow(/ENOSPC: injected/);
      const logged = errors.mock.calls.map(c => c.join(' ')).join('\n');
      expect(logged).toMatch(/^\[Files\] /m);
      expect(logged).toContain('.env.tmp');
      expect(logged).toContain('EBUSY');
      expect(fs.readFileSync(target, 'utf-8')).toBe('TOKEN=old\n');
    } finally {
      errors.mockRestore();
      h.unlinkFaults.clear();
      fs.rmSync(`${target}.tmp`, { force: true });
    }
  });
});

describe('NM218 a replace is flushed to the disk before it answers', () => {
  const old = () => {
    const target = path.resolve(caseDir(), '.env');
    fs.writeFileSync(target, 'TOKEN=old\n');
    return target;
  };
  const held = (target: string) => ({ text: fs.readFileSync(target, 'utf-8'), tmp: fs.existsSync(`${target}.tmp`), open: h.fds.size });
  const caught = (run: () => void): any => {
    try { run(); } catch (err) { return err; }
    return null;
  };

  for (const [name, write] of writers) {
    it(`${name}: the whole text and its mode are flushed before the rename, and the folder after it`, () => {
      const target = old();
      onPlatform('linux');
      write(target, 'TOKEN=new\n');
      const steps = [`flush ${target}.tmp holding TOKEN=new\n`, `rename ${target}`, `flush folder ${path.dirname(target)}`];
      expect(h.steps.filter(s => !s.startsWith('chmod'))).toEqual(steps);
      if (name !== 'writeFileAtomic') expect(h.steps[0]).toBe(`chmod ${target}.tmp`);
      expect(held(target)).toEqual({ text: 'TOKEN=new\n', tmp: false, open: 0 });
    });

    it(`${name}: a text that cannot be flushed throws, and leaves the target as it was and no tmp`, () => {
      const target = old();
      h.flushFaults.set(`${target}.tmp`, 'EIO');
      expect(caught(() => write(target, 'TOKEN=new\n'))?.code).toBe('EIO');
      expect(h.steps).not.toContain(`rename ${target}`);
      expect(held(target)).toEqual({ text: 'TOKEN=old\n', tmp: false, open: 0 });
    });

    it(`${name}: EINVAL and EPERM from the flush of the text are errors too`, () => {
      for (const code of ['EINVAL', 'EPERM']) {
        const target = old();
        h.flushFaults.set(`${target}.tmp`, code);
        expect(caught(() => write(target, 'TOKEN=new\n'))?.code).toBe(code);
        expect(held(target)).toEqual({ text: 'TOKEN=old\n', tmp: false, open: 0 });
      }
    });

    it(`${name}: a folder flush that fails is one log line, the new text is in place, and the next write works`, () => {
      const target = old();
      onPlatform('linux');
      h.flushFaults.set(path.dirname(target), 'EIO');
      const logs = (['log', 'warn', 'error'] as const).map(kind => vi.spyOn(console, kind).mockImplementation(() => {}));
      try {
        expect(caught(() => write(target, 'TOKEN=new\n'))).toBeNull();
        expect(held(target)).toEqual({ text: 'TOKEN=new\n', tmp: false, open: 0 });
        expect(logs.flatMap(log => log.mock.calls)).toEqual([[
          '[Store] .env was written, but its folder could not be flushed (EIO): a power cut right now could bring back the text from before.',
        ]]);
        h.flushFaults.clear();
        write(target, 'TOKEN=newer\n');
        expect(held(target)).toEqual({ text: 'TOKEN=newer\n', tmp: false, open: 0 });
        expect(logs.flatMap(log => log.mock.calls)).toHaveLength(1);
      } finally {
        for (const log of logs) log.mockRestore();
      }
    });

    it(`${name}: a folder that cannot be closed after the rename is no error of the write`, () => {
      const target = old();
      onPlatform('linux');
      h.closeFaults.set(path.dirname(target), 'EIO');
      expect(caught(() => write(target, 'TOKEN=new\n'))).toBeNull();
      expect(held(target)).toEqual({ text: 'TOKEN=new\n', tmp: false, open: 0 });
    });

    it(`${name}: a rename that fails throws its own error, and leaves the target as it was and no tmp`, () => {
      const target = old();
      onPlatform('linux');
      h.renameFaults.set(target, 'EACCES');
      h.closeFaults.set(path.dirname(target), 'EIO');
      expect(caught(() => write(target, 'TOKEN=new\n'))?.code).toBe('EACCES');
      expect(h.steps).not.toContain(`flush folder ${path.dirname(target)}`);
      expect(held(target)).toEqual({ text: 'TOKEN=old\n', tmp: false, open: 0 });
    });

    it(`${name}: a folder that cannot be opened stops the write before the rename`, () => {
      const target = old();
      onPlatform('linux');
      h.openFaults.set(path.dirname(target), 'EMFILE');
      expect(caught(() => write(target, 'TOKEN=new\n'))?.code).toBe('EMFILE');
      expect(held(target)).toEqual({ text: 'TOKEN=old\n', tmp: false, open: 0 });
    });

    it(`${name}: a filesystem without a folder flush is no error and no log line`, () => {
      onPlatform('linux');
      const logs = (['log', 'warn', 'error'] as const).map(kind => vi.spyOn(console, kind).mockImplementation(() => {}));
      try {
        for (const faults of [h.openFaults, h.flushFaults]) {
          for (const code of ['EINVAL', 'EPERM', 'ENOTSUP', 'ENOSYS']) {
            const target = old();
            faults.set(path.dirname(target), code);
            write(target, 'TOKEN=new\n');
            expect(held(target)).toEqual({ text: 'TOKEN=new\n', tmp: false, open: 0 });
          }
        }
        for (const log of logs) expect(log).not.toHaveBeenCalled();
      } finally {
        for (const log of logs) log.mockRestore();
      }
    });

    it(`${name}: on Windows the text is flushed and the folder is not opened`, () => {
      const target = old();
      onPlatform('win32');
      h.openFaults.set(path.dirname(target), 'EISDIR');
      write(target, 'TOKEN=new\n');
      expect(h.steps.filter(s => !s.startsWith('chmod'))).toEqual([`flush ${target}.tmp holding TOKEN=new\n`, `rename ${target}`]);
      expect(held(target)).toEqual({ text: 'TOKEN=new\n', tmp: false, open: 0 });
    });
  }

  it('a staged file is flushed before put is called, and put flushes the folder', () => {
    const target = old();
    onPlatform('linux');
    const staged = stageFileKeepingOwner(target, 'TOKEN=new\n', 0o600);
    expect(h.steps).toEqual([`chmod ${target}.tmp`, `flush ${target}.tmp holding TOKEN=new\n`]);
    expect(held(target)).toEqual({ text: 'TOKEN=old\n', tmp: true, open: 0 });
    h.steps.length = 0;
    staged.put();
    expect(h.steps).toEqual([`rename ${target}`, `flush folder ${path.dirname(target)}`]);
    expect(held(target)).toEqual({ text: 'TOKEN=new\n', tmp: false, open: 0 });
  });

  it('a staged file that cannot be flushed throws at once, before there is anything to put', () => {
    const target = old();
    h.flushFaults.set(`${target}.tmp`, 'ENOSPC');
    expect(caught(() => stageFileKeepingOwner(target, 'TOKEN=new\n'))?.code).toBe('ENOSPC');
    expect(held(target)).toEqual({ text: 'TOKEN=old\n', tmp: false, open: 0 });
  });
});
