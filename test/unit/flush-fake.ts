// fs.promises for a file that mocks 'fs', with the steps of an awaited flush (open, sync, close) open to the test.
type Fs = typeof import('fs');

export interface FlushHooks {
  /** Before a path is opened; a throw refuses the open. */
  open?: (target: string, flags: string) => void;
  /** Before the disk is asked to flush; a throw fails the flush, a pending promise holds it. */
  sync?: (target: string) => void | Promise<void>;
  /** After the flush ended. */
  synced?: (target: string) => void;
  closed?: (target: string) => void;
  /** Before a piece of at most `length` bytes is read; a throw fails the read, a pending promise holds it. */
  read?: (target: string, length: number) => void | Promise<void>;
  /** A file that is flushed in a folder's place, because Windows cannot open a folder. */
  standIn?: string;
}

export function flushMock(real: Fs, hooks: FlushHooks): Fs['promises'] {
  const open = async (file: any, flags?: any, mode?: any) => {
    const target = String(file);
    hooks.open?.(target, String(flags));
    const folder = hooks.standIn !== undefined && real.existsSync(target) && real.statSync(target).isDirectory();
    if (folder) real.writeFileSync(hooks.standIn!, '');
    const handle = await (folder ? real.promises.open(hooks.standIn!, 'r+') : real.promises.open(file, flags, mode));
    const sync = handle.sync.bind(handle);
    const close = handle.close.bind(handle);
    if (hooks.read) {
      const read = handle.read.bind(handle) as (...a: any[]) => Promise<any>;
      handle.read = (async (...a: any[]) => {
        await hooks.read!(target, a[2]);
        return read(...a);
      }) as typeof handle.read;
    }
    handle.sync = async () => {
      await hooks.sync?.(target);
      await sync();
      hooks.synced?.(target);
    };
    handle.close = async () => {
      await close();
      hooks.closed?.(target);
    };
    return handle;
  };
  return { ...real.promises, open } as Fs['promises'];
}
