import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What the log of a build says of the settings files whose mount it leaves. docker is nm72-fake.ts with its image store on.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nmm-build-config-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => h.mode,
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  listContainersByBotId: async () => [],
  listPublishedHostPorts: () => new Map(),
  checkDockerConnection: async () => true,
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
    isSourceCloned: () => true, getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));

import * as fs from 'fs';
import * as configFileManager from '../../src/config/configFileManager';
import * as containerManager from '../../src/docker/containerManager';
import { buildBench } from './nm86-bot';

const { repoFile, reset, writeBot } = buildBench(h);
const P = '/app/config/app.yml';
const Q = '/app/config/other.yml';
const OFFERED = 'token: x\n';

const compose = (app: string[], worker: string[] = []) => {
  const volumes = (list: string[]) => (list.length ? `    volumes:\n${list.map(v => `      - ${v}\n`).join('')}` : '');
  return `services:\n  app:\n    image: ghcr.io/x/app:1\n    build: .\n${volumes(app)}  worker:\n    image: redis:7\n${volumes(worker)}x-casaos:\n  main: app\n  build: app\n`;
};
const offered = (path: string) => ({ path, body: OFFERED, defaultHash: configFileManager.textHash(OFFERED) });
async function build(text: string, files: Parameters<typeof configFileManager.setConfigFiles>[1]): Promise<string[]> {
  repoFile('docker-compose.yml', text);
  writeBot(false);
  configFileManager.setConfigFiles('b1', files);
  expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
  return containerManager.getBotLogCollector('b1').getLogs().map(e => e.message);
}

beforeEach(() => {
  reset();
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe.each(['docker', 'casaos'] as const)('the settings files of a build (%s mode)', (mode) => {
  beforeEach(() => { h.mode = mode; });
  const kept = (lines: string[]) => lines.filter(l => l.startsWith('[Config] Kept the mount'));

  it('the log names every file whose mount stays, in one line', async () => {
    const lines = await build(compose([`/etc/shared/app.yml:${P}`, `/etc/shared/other.yml:${Q}`]), [offered(P), offered(Q)]);
    expect(kept(lines)).toEqual([`[Config] Kept the mount of the compose for ${P}, ${Q}: the stored text is the repository's own`]);
  }, 40_000);

  it('the log has no such line when no mount stays', async () => {
    expect(kept(await build(compose([`/etc/shared/app.yml:${P}`]), [{ path: P, body: 'mine' }]))).toEqual([]);
  }, 40_000);

  it.each([
    ["the repository's own text: no line on another service that reads another file there", offered(P), []],
    ['a text of the user: the log names that service', { path: P, body: 'mine' }, [`[Config] In the new compose, service worker still reads ${P} from /etc/sidecar/app.yml`]],
  ])('%s', async (_name, file, want) => {
    const lines = await build(compose([`./app.yml:${P}`], [`/etc/sidecar/app.yml:${P}`]), [file]);
    expect(lines.filter(l => l.includes('still reads'))).toEqual(want);
  }, 40_000);
});
