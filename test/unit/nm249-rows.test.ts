import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM249, case N5: a key of a config example with a plain name, whose example value is an address with a password, in the
// form that adds a bot. Asked over the manager's local socket; the real app, stores, containerManager and source manager
// run over nm72-fake.ts with a real git clone. Every build fails, since the cases are about what the add stores.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm249-rows-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return { dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: null as string | null, mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => h.mode,
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  listBotContainers: async () => [],
  listBotContainersAsync: async () => [],
  listContainersByBotId: async () => [],
  listPublishedHostPorts: () => new Map(),
  checkDockerConnection: async () => true,
}));

import * as fs from 'fs';
import * as path from 'path';
import { logCollectors } from '../../src/build/logCollector';
import { Client } from '../../src/cli/client';
import * as containerManager from '../../src/docker/containerManager';
import { createServers } from '../../src/webui/server';
import { fake } from './nm72-fake';
import { git, goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { commits, makeOrigin, origin } = bench;

const LONG = 90_000;
const FORM = '3f2c7a10-5b1d-4c3e-9a77-0d4f6b8e2491';
const EXAMPLE = 'redis://user:q7Zk4Wx9Jv2Rb8Ty@cache:6379';
const PLAIN = 'redis://cache:6379';

const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\nm249-rows-${process.pid}` : path.join(h.dir, 'manager.sock');
const client = new Client({ socketPath });
let servers: ReturnType<typeof createServers>;

const registryFile = path.join(h.dir, 'instances.json');
const sourcesFile = path.join(h.dir, 'sources.json');
const bots = (): Record<string, any> => (fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, 'utf-8')).instances : {});
const envStore = (id: string) => JSON.parse(fs.readFileSync(path.join(h.dir, 'bots', id, 'env', 'storage.json'), 'utf-8'));
const idle = (id: string) => vi.waitFor(() => expect(containerManager.isBotBusy(id)).toBeNull(), { timeout: 60_000, interval: 5 });

/** These files are part of the source's newest commit, so the build of the add finds them too. */
function commitToSource(files: Record<string, string>): void {
  git(origin, 'reset', '-q', '--hard', commits.from);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(origin, name), text);
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'files of a case');
  git(h.repo, 'fetch', '-q', 'origin');
  git(h.repo, 'reset', '-q', '--hard', 'origin/main');
}

/** The id of the bot that this form made. */
async function added(vars: Record<string, string>): Promise<string> {
  const { status, body } = await client.request('POST', '/api/bots/add', { body: { form: FORM, sourceId: 'src1', name: 'Community Bot', vars } }) as { status: number; body: any };
  expect([status, body]).toEqual([200, expect.objectContaining({ success: true, again: false })]);
  await idle(body.id);
  return body.id;
}

beforeAll(async () => {
  makeOrigin();
  servers = createServers();
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
}, LONG);
beforeEach(() => {
  for (const level of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  fs.rmSync(h.repo, { recursive: true, force: true });
  bench.reset();
  const { sources } = JSON.parse(fs.readFileSync(sourcesFile, 'utf-8'));
  fs.writeFileSync(sourcesFile, JSON.stringify({ sources: { src1: { ...sources.src1, url: 'https://github.com/x/plain-bot', composeName: null } } }));
  fake.buildFail = () => 'the build broke';
  for (const left of ['work-logs', 'active-ops.json']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  commitToSource({ 'config.example.json': JSON.stringify({ cacheUri: EXAMPLE }) });
});
afterEach(async () => {
  for (const id of Object.keys(bots())) {
    await idle(id);
    containerManager.endOnlineWait(id, 'next case');
    logCollectors.remove(id);
  }
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('NM249 N5: an example address with a password under a plain name, in the form of an add', () => {
  it('the source still marks the row', async () => {
    const { status, body } = await client.request('GET', '/api/sources/src1/envs') as { status: number; body: any };
    expect(status).toBe(200);
    expect(body.vars.find((v: any) => v.key === 'cacheUri')).toMatchObject({ sensitive: true, source: 'config', required: false });
  }, LONG);

  it.each(['', '  '])('a blank for it ("%s") is left out, so the bot keeps its own default', async (blank) => {
    const id = await added({ LOG_LEVEL: 'info', cacheUri: blank });
    expect(envStore(id)).toEqual({ vars: { LOG_LEVEL: 'info' }, encrypted: {} });
    expect(bots()[id].envVars).toEqual({ LOG_LEVEL: 'info' });
    expect(bots()[id].adding.vars).toEqual(['LOG_LEVEL']);
  }, LONG);

  it('an address without a password is stored as an ordinary setting', async () => {
    const id = await added({ LOG_LEVEL: 'info', cacheUri: PLAIN });
    expect(envStore(id)).toEqual({ vars: { LOG_LEVEL: 'info', cacheUri: PLAIN }, encrypted: {} });
    expect(bots()[id].envVars).toEqual({ LOG_LEVEL: 'info', cacheUri: PLAIN });
  }, LONG);
});
