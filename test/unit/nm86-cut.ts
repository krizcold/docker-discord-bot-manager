// The cut of a running operation: a copy of the disk and of nm72-fake.ts's docker at one point of it. The operation then
// runs out, the copy is put back, and the manager's start-up calls run over it. The test file mocks what buildBench needs.
import * as fs from 'fs';
import * as path from 'path';
import { expect, vi } from 'vitest';
import * as atomicFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import { forgetReport } from '../../src/instance/botReport';
import { resumeChains } from '../../src/instance/chain';
import { resetMaintenanceState } from '../../src/instance/maintenance';
import * as sourceManager from '../../src/source/sourceManager';
import { fake } from './nm72-fake';

export function cutBench(h: { dir: string }) {
  const CUT_DIR = `${h.dir}-cut`;
  const ON_DISK = ['instances.json', 'active-ops.json', 'work-logs', 'bots', 'DATA', 'sources', 'sources.json'];
  let cut: { containers: typeof fake.containers; images: typeof fake.images } | null = null;

  /** Only the first cut of an operation counts. */
  function takeCut(): void {
    if (cut) return;
    fs.rmSync(CUT_DIR, { recursive: true, force: true });
    fs.mkdirSync(CUT_DIR);
    for (const name of ON_DISK) if (fs.existsSync(path.join(h.dir, name))) fs.cpSync(path.join(h.dir, name), path.join(CUT_DIR, name), { recursive: true });
    cut = { containers: structuredClone(fake.containers), images: structuredClone(fake.images) };
  }

  /** Puts the disk and docker back to the cut. */
  function putBack(): void {
    expect(cut, 'the operation never reached the cut').not.toBeNull();
    // The memory of a manager that ends drops its waits; what this writes is replaced by the disk of the cut.
    for (const id of ['b1', 'b2']) containerManager.endOnlineWait(id, 'cut');
    for (const name of ON_DISK) {
      fs.rmSync(path.join(h.dir, name), { recursive: true, force: true });
      if (fs.existsSync(path.join(CUT_DIR, name))) fs.cpSync(path.join(CUT_DIR, name), path.join(h.dir, name), { recursive: true });
    }
    Object.assign(fake, { containers: cut!.containers, images: cut!.images, onBuild: null, onUp: null });
    cut = null;
  }

  const forgetCut = () => { cut = null; };
  const removeCut = () => fs.rmSync(CUT_DIR, { recursive: true, force: true });

  /** The manager's start: what index.ts runs, in its order. */
  async function boot(): Promise<void> {
    for (const id of ['b1', 'b2']) forgetReport(id);
    resetMaintenanceState();
    containerManager.loadOpRecords();
    containerManager.resetTransientStatuses();
    await containerManager.syncContainerStates();
    sourceManager.removeLeftGitLocks();
    containerManager.removeCutAdds();
    containerManager.resumeLanes();
    resumeChains();
    containerManager.settleCutWork();
  }

  const idle = (bot = 'b1') => vi.waitFor(() => expect(containerManager.isBotBusy(bot)).toBeNull(), { timeout: 30_000, interval: 5 });

  /** Cuts before the first registry write whose b1 record matches. */
  function beforeRecord(match: (record: any) => boolean): () => void {
    const write = atomicFile.writeFileAtomic;
    const spy = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && match(JSON.parse(String(data)).instances.b1)) takeCut();
      return write(file, data, ...rest);
    });
    return () => spy.mockRestore();
  }

  return { takeCut, putBack, forgetCut, removeCut, boot, idle, beforeRecord };
}
