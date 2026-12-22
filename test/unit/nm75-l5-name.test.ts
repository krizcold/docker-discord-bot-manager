import { spawnSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as dbPin from '../../src/instance/dbImagePin';

// NM75 [linux, real docker]: alpine:3.19 and alpine:3.20 are two builds of one tag, as in computer 1's experiment. On
// containerd's image store a move of alpine:3.19 to the other build strips the old build's digest name; a pull by
// digest (dbPin.nameDigest, the manager's own name function) makes a name that survives the move. Docker must have
// alpine:3.19 and alpine:3.20 and reach the registry; alpine:3.19 is put back on its build at the end.
const TAG = 'alpine:3.19';
const OTHER = 'alpine:3.20';
const KEEP = `nm75-l5-keep-${process.pid}`;

const run = (args: string[]) => {
  const r = spawnSync('docker', args, { encoding: 'utf-8', timeout: 300_000 });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
};
const dockerRuns = process.platform === 'linux' && (() => {
  try {
    return run(['version']).status === 0 && run(['image', 'inspect', TAG]).status === 0 && run(['image', 'inspect', OTHER]).status === 0;
  } catch {
    return false;
  }
})();
const containerdStore = () => run(['info', '-f', '{{json .DriverStatus}}']).out.includes('io.containerd.snapshotter');
const runsByDigest = (ref: string) => run(['run', '--rm', '--pull', 'never', '--entrypoint', 'true', ref]).status;

let pinned = '';
let otherId = '';
let keepId = '';

beforeAll(async () => {
  if (!dockerRuns) return;
  const read = await dbPin.imageDigest(TAG, 'alpine');
  if ('digest' in read && read.digest) pinned = read.digest;
  otherId = run(['image', 'inspect', '-f', '{{.Id}}', OTHER]).out;
  // A container on the old build keeps its content on the machine while no name points at it.
  run(['create', '--name', KEEP, TAG, 'true']);
  keepId = run(['container', 'inspect', '-f', '{{.Image}}', KEEP]).out;
}, 180_000);

afterAll(() => {
  if (!dockerRuns) return;
  if (pinned) {
    run(['pull', '-q', pinned]);
    run(['tag', pinned, TAG]);
  }
  run(['rm', '-f', '-v', KEEP]);
}, 180_000);

describe.skipIf(!dockerRuns)('NM75: a pinned digest keeps its name across a move of its tag (Linux with docker)', () => {
  it('without a pull by digest the name goes with the tag on containerd; with nameDigest it survives', async () => {
    expect(pinned).toMatch(/^alpine@sha256:[0-9a-f]{64}$/);
    expect(otherId).not.toBe('');
    expect(keepId).not.toBe('');
    const containerd = containerdStore();

    if (containerd) {
      expect(await dbPin.digestResolves(pinned)).toBe(true);
      expect(run(['tag', OTHER, TAG]).status).toBe(0);
      const fresh = 'the daemon already held a digest name for the old build, so this test needs a fresh daemon';
      expect(await dbPin.digestResolves(pinned), fresh).toBe(false);
      expect(runsByDigest(pinned), fresh).not.toBe(0);
    } else {
      console.log('[NM75] This daemon uses the classic image store, where a digest name survives a tag move; only the half with nameDigest is checked');
    }

    expect(run(['pull', '-q', TAG]).status).toBe(0);
    expect(run(['image', 'inspect', '-f', '{{.Id}}', TAG]).out).not.toBe(otherId);
    expect(await dbPin.digestResolves(pinned)).toBe(true);
    expect(await dbPin.nameDigest(pinned)).toBeNull();
    expect(run(['tag', OTHER, TAG]).status).toBe(0);
    expect(await dbPin.digestResolves(pinned)).toBe(true);
    expect(runsByDigest(pinned)).toBe(0);
  }, 300_000);
});
