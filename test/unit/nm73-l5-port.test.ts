import { spawnSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// NM73 [linux, real docker]: a bot whose managed database has replication with a published port (the Restart after
// the record gains it publishes the port) is updated; the build writes the database service without the port, and the
// database container keeps its id, its start time, its image and the port it publishes. Docker must have pulled
// postgres:16-alpine and alpine:3.20 before the run.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm73-l5-port-'));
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
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { SMDB } from './migrate-fake';

const ID = `nm73l5${process.pid}`;
const DB = `${ID}-fleet-postgres`;
const NET = 'dbm_internal';
const PORT = 20000 + (process.pid % 10000);
const registry = path.join(h.dir, 'instances.json');
const composeFile = path.join(h.dir, 'bots', ID, 'docker-compose.yml');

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
const hostPorts = (c: any): string[] => ((c.HostConfig.PortBindings ?? {})['5432/tcp'] ?? []).map((b: any) => String(b.HostPort));
const dbPorts = (): string[] => (YAML.parse(fs.readFileSync(composeFile, 'utf-8')).services['fleet-postgres']?.ports ?? []).map(String);

let madeNet = false;

beforeAll(() => {
  if (!dockerRuns) return;
  if (run(['network', 'inspect', NET]).status !== 0) madeNet = run(['network', 'create', NET]).status === 0;
  fs.mkdirSync(path.join(h.repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n');
  fs.writeFileSync(path.join(h.repo, 'Dockerfile'), 'FROM alpine:3.20\nCMD ["sleep", "3600"]\n');
  fs.mkdirSync(path.join(h.dir, 'bots', ID, 'env'), { recursive: true });
  fs.writeFileSync(registry, JSON.stringify({ instances: { [ID]: {
    id: ID, sanitizedName: ID, displayName: 'L5', titleName: 'L5', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB,
    envVars: { DATA_BACKEND: 'postgres' }, lastBuiltCommit: null, updateToken: 'tok-nm73-l5-0123456789', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
  } } }));
  envManager.setEnvVars(ID, { DATA_BACKEND: 'postgres' });
});

afterAll(() => {
  if (dockerRuns) {
    if (fs.existsSync(composeFile)) run(['compose', '-f', composeFile, '-p', ID, 'down', '-v']);
    run(['rm', '-f', '-v', DB]);
    run(['volume', 'rm', `${ID}-fleet-postgres-data`]);
    for (const name of run(['images', '--filter', `label=dbm.bot=${ID}`, '--format', '{{.Repository}}:{{.Tag}}']).out.split('\n').filter(Boolean)) run(['rmi', name]);
    if (madeNet) run(['network', 'rm', NET]);
  }
  fs.rmSync(h.dir, { recursive: true, force: true });
}, 180_000);

describe.skipIf(!dockerRuns)('NM73: Update of a bot whose database publishes its replication port (Linux with docker)', () => {
  it('the container id, its start time, its image and its published port stay', async () => {
    expect((await containerManager.buildBot(ID)).success).toBe(true);
    expect((await containerManager.startBot(ID)).success).toBe(true);
    const reg = JSON.parse(fs.readFileSync(registry, 'utf-8'));
    expect(reg.instances[ID].fleetDb).toMatchObject({ containerName: DB });
    reg.instances[ID].fleetDb.replication = { role: 'smdb_join', password: 'join-pw', hostPort: PORT, publicHost: 'main.invalid', certHost: 'main.invalid' };
    fs.writeFileSync(registry, JSON.stringify(reg));
    expect((await containerManager.restartBot(ID)).success).toBe(true);
    const before = inspect(DB);
    expect(hostPorts(before)).toEqual([String(PORT)]);
    const r = await containerManager.pullAndRebuild(ID);
    expect(r.success).toBe(true);
    const after = inspect(DB);
    expect(after.Id).toBe(before.Id);
    expect(after.State.StartedAt).toBe(before.State.StartedAt);
    expect(after.Image).toBe(before.Image);
    expect(hostPorts(after)).toEqual([String(PORT)]);
    expect(dbPorts()).toEqual([`${PORT}:5432`]);
  }, 300_000);
});
