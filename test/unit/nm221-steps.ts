/**
 * An fs module that writes down each flush and rename. A folder's flush is only written down, never run: Windows cannot
 * do it. The platform is the case's to set.
 */
import * as path from 'path';

export const disk = { steps: [] as string[], opened: new Map<number, string>() };

export function stepsFsMock(real: typeof import('fs')): any {
  const isFolder = (fd: number) => real.fstatSync(fd).isDirectory();
  const wrap = {
    openSync: (p: any, ...rest: any[]) => {
      const fd = (real.openSync as any)(p, ...rest);
      disk.opened.set(fd, path.resolve(String(p)));
      return fd;
    },
    closeSync: (fd: number) => {
      disk.opened.delete(fd);
      real.closeSync(fd);
    },
    fsyncSync: (fd: number) => {
      const at = disk.opened.get(fd);
      if (isFolder(fd)) return void disk.steps.push(`flush folder ${at}`);
      disk.steps.push(`flush ${at}`);
      real.fsyncSync(fd);
    },
    renameSync: (from: any, to: any) => {
      real.renameSync(from, to);
      disk.steps.push(`rename ${path.resolve(String(to))}`);
    },
  };
  return { ...real, ...wrap, default: { ...real, ...wrap } };
}

/** What a flushed write of this file leaves in the steps, one after the other. */
export const flushedWrite = (file: string): string[] => [`flush ${file}.tmp`, `rename ${file}`, `flush folder ${path.dirname(file)}`];

/** The steps from the first one that names this file's tmp, as many as a flushed write has. */
export function stepsOf(file: string): string[] {
  const at = disk.steps.findIndex(s => s.endsWith(`${file}.tmp`) || s === `rename ${file}`);
  return at < 0 ? [] : disk.steps.slice(at, at + 3);
}

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
export const onPlatform = (value: string): void => { Object.defineProperty(process, 'platform', { ...realPlatform, value }); };
export const platformBack = (): void => { Object.defineProperty(process, 'platform', realPlatform); };
