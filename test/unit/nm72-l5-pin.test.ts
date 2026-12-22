import { spawnSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// NM72 test 5 [linux, real docker]: a bot whose managed database the manager wrote is updated after postgres:16-alpine
// moved to another build on the machine; the database container keeps its id, its start time and its image. Docker
// must have pulled postgres:16-alpine and alpine:3.20 before the run; nothing else is fetched.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm72-l5-pin-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40) };
});

vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('simple-git', () => {
  const make = () => {
    const client: any = { env: () => client, log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }), revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'), raw: async () => '' };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  const fetchSourceHeld = async () => ({ hasUpdates: false, behindBy: 0 });
  return {
    ...real,
    getSource: (id: string) => ({ id, url: 'https://github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { SMDB } from './migrate-fake';

const ID = `nm72l5${process.pid}`;
const DB = `${ID}-fleet-postgres`;
const NET = 'dbm_internal';
const MOVED = `nm72-l5-moved-${process.pid}`;

const run = (args: string[]) => {
  const r = spawnSync('docker', args, { encoding: 'utf-8', timeout: 300_000 });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
};
const dockerRuns = process.platform === 'linux' && (() => {
  try {
    return run(['version']).status === 0 && run(['image', 'inspect', 'postgres:16-alpine']).status === 0 && run(['image', 'inspect', 'alpine:3.20']).status === 0;
  } catch {
    return false;
  }
})();
const inspect = (name: string) => JSON.parse(run(['container', 'inspect', name]).out)[0];

let madeNet = false;
let tagWas = '';

beforeAll(() => {
  if (!dockerRuns) return;
  tagWas = run(['image', 'inspect', '-f', '{{.Id}}', 'postgres:16-alpine']).out;
  if (run(['network', 'inspect', NET]).status !== 0) madeNet = run(['network', 'create', NET]).status === 0;
  fs.mkdirSync(path.join(h.repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n');
  fs.writeFileSync(path.join(h.repo, 'Dockerfile'), 'FROM alpine:3.20\nCMD ["sleep", "3600"]\n');
  fs.mkdirSync(path.join(h.dir, 'bots', ID, 'env'), { recursive: true });
  fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { [ID]: {
    id: ID, sanitizedName: ID, displayName: 'L5', titleName: 'L5', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB,
    envVars: { DATA_BACKEND: 'postgres' }, lastBuiltCommit: null, updateToken: 'tok-nm72-l5-0123456789', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
  } } }));
  envManager.setEnvVars(ID, { DATA_BACKEND: 'postgres' });
});

afterAll(() => {
  if (dockerRuns) {
    if (tagWas) run(['tag', tagWas, 'postgres:16-alpine']);
    const compose = path.join(h.dir, 'bots', ID, 'docker-compose.yml');
    if (fs.existsSync(compose)) run(['compose', '-f', compose, '-p', ID, 'down', '-v']);
    run(['rm', '-f', '-v', DB]);
    run(['volume', 'rm', `${ID}-fleet-postgres-data`]);
    run(['rmi', MOVED]);
    for (const name of run(['images', '--filter', `label=dbm.bot=${ID}`, '--format', '{{.Repository}}:{{.Tag}}']).out.split('\n').filter(Boolean)) run(['rmi', name]);
    if (madeNet) run(['network', 'rm', NET]);
  }
  fs.rmSync(h.dir, { recursive: true, force: true });
}, 180_000);

describe.skipIf(!dockerRuns)('NM72 test 5: Update after the tag moved leaves the database container as it was (Linux with docker)', () => {
  it('the container id, its start time and its image stay; the compose names the pinned digest', async () => {
    expect((await containerManager.buildBot(ID)).success).toBe(true);
    expect((await containerManager.startBot(ID)).success).toBe(true);
    const pinned = containerManager.getBot(ID)!.fleetDb!.image!;
    expect(pinned).toMatch(/^postgres@sha256:[0-9a-f]{64}$/);
    const before = inspect(DB);
    const dir = fs.mkdtempSync(path.join(h.dir, 'moved-'));
    fs.writeFileSync(path.join(dir, 'Dockerfile'), `FROM ${pinned}\nLABEL nm72.moved="${process.pid}"\n`);
    expect(run(['build', '-t', MOVED, dir]).status).toBe(0);
    expect(run(['tag', MOVED, 'postgres:16-alpine']).status).toBe(0);
    const r = await containerManager.pullAndRebuild(ID);
    expect(r.success).toBe(true);
    const after = inspect(DB);
    expect(after.Id).toBe(before.Id);
    expect(after.State.StartedAt).toBe(before.State.StartedAt);
    expect(after.Image).toBe(before.Image);
    expect(fs.readFileSync(path.join(h.dir, 'bots', ID, 'docker-compose.yml'), 'utf-8')).toContain(`image: ${pinned}`);
  }, 300_000);
});
