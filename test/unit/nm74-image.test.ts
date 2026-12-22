import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM74's changes to U's step, through POST /api/bots/:id/database/image as nm72-image.test.ts drives it: the running
// container's image read first, `only`, the backup slot, the shutdown refusal, the repository and major of the pin,
// and `back` on a failure after a recreate.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm74-image-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40) };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/dockerClient')>();
  const { fake } = await import('./nm72-fake');
  const listing = () => Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service }));
  return {
    ...real,
    buildImage: async () => {},
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
    imageState: async () => 'present',
  };
});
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
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { DB_IMAGE_TIMING, IMAGE_SLOT_REFUSAL, updateDatabaseImage } from '../../src/instance/dbImage';
import { claimFleetBackupBusy, isFleetBackupBusy, releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { databaseLaneBlocker } from '../../src/instance/fleetBackup';
import { composeCalls, fake } from './nm72-fake';
import { botFiles, DB, D_REF, E_REF } from './nm72-bot';

const { registryPath, stored, composeFile, services, setRecord, reset, runningBot } = botFiles(h);
const router = createBotRoutes({ clients: new Set() } as any);
const post = async (body: unknown): Promise<{ status: number; body: any }> => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/database/image' && l.route.methods.post);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1' }, query: {}, body, headers: {} }, res);
  return { status: res.statusCode, body: res.body };
};
const NEW = { id: 'sha256:new', digests: [E_REF] };
const forced = (from: number) => composeCalls(from, 'up').filter(c => c.includes('--force-recreate'));
const pullsSince = (from: number) => fake.calls.slice(from).filter(c => c.startsWith('pull '));

beforeEach(async () => {
  reset();
  Object.assign(DB_IMAGE_TIMING, { readyMs: 300, pauseMs: 10 });
  await runningBot();
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM74 the image step', () => {
  it('a record ahead of the container: the question moves from the image the container runs, and the step recreates', async () => {
    fake.pullTo = NEW;
    fake.versions['sha256:new'] = '16.6';
    setRecord({ image: E_REF });
    // The cut step pulled E by digest before it wrote the record; NM75 names it again before the tag pull.
    fake.registry[E_REF] = NEW;
    const asked = await post({ which: 'main' });
    expect(asked.body).toMatchObject({ success: true, from: { image: D_REF, version: '16.4' }, to: { image: E_REF }, same: false });
    const from = fake.calls.length;
    const done = await post({ which: 'main', confirm: true, only: E_REF });
    expect(done.body).toMatchObject({ success: true, restarted: true });
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(fake.containers[DB].imageId).toBe('sha256:new');
  }, 30_000);

  it('only that differs from the tag: refused with nothing changed and no pull, directly and through the route', async () => {
    fake.pullTo = NEW;
    fake.versions['sha256:new'] = '16.6';
    await post({ which: 'main' });
    fake.images['postgres:16-alpine'] = { id: 'sha256:other', digests: [`postgres@sha256:${'c'.repeat(64)}`] };
    const created = fake.containers[DB].created;
    let from = fake.calls.length;
    const r = await updateDatabaseImage('b1', 'main', { only: E_REF });
    expect(r).toEqual({ success: false, error: 'postgres:16-alpine on this machine moved to another build after its versions were read; nothing was changed' });
    expect(pullsSince(from)).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual([]);
    from = fake.calls.length;
    const routed = await post({ which: 'main', confirm: true, only: E_REF });
    expect(routed.status).toBe(409);
    expect(pullsSince(from)).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(fake.containers[DB].created).toBe(created);
    expect(stored().fleetDb.image).toBe(D_REF);
    expect(services()['fleet-postgres'].image).toBe(D_REF);
    expect((await post({ which: 'main', confirm: true, only: 'postgres:16-alpine' })).status).toBe(400);
  }, 30_000);

  it('U without only still pulls the tag once in its step', async () => {
    fake.pullTo = NEW;
    fake.versions['sha256:new'] = '16.6';
    const from = fake.calls.length;
    const done = await post({ which: 'main', confirm: true });
    expect(done.body).toMatchObject({ success: true, restarted: true });
    expect(pullsSince(from)).toEqual([`pull -q ${D_REF}`, 'pull postgres:16-alpine', `pull -q ${E_REF}`]);
  }, 30_000);

  it('a held backup slot refuses the question and the step with nothing pulled; the step holds the slot while it runs', async () => {
    fake.pullTo = NEW;
    fake.versions['sha256:new'] = '16.6';
    expect(claimFleetBackupBusy('b1')).toBe(true);
    let from = fake.calls.length;
    try {
      expect((await post({ which: 'main' })).body).toEqual({ success: false, error: IMAGE_SLOT_REFUSAL });
      expect((await post({ which: 'main', confirm: true })).body).toEqual({ success: false, error: IMAGE_SLOT_REFUSAL });
      expect(fake.calls.slice(from)).toEqual([]);
    } finally {
      releaseFleetBackupBusy('b1');
    }
    let heldInStep = false;
    let laneInStep: string | null = null;
    fake.extra = (_cmd, args) => {
      if (args[0] === 'exec' && args.includes('pg_isready')) {
        heldInStep = isFleetBackupBusy('b1');
        laneInStep = databaseLaneBlocker();
      }
      return undefined;
    };
    from = fake.calls.length;
    expect((await post({ which: 'main', confirm: true })).body).toMatchObject({ success: true, restarted: true });
    expect(heldInStep).toBe(true);
    expect(laneInStep).toMatch(/^operation 'db-image' is running on \S+$/);
    expect(databaseLaneBlocker()).toBeNull();
    expect(isFleetBackupBusy('b1')).toBe(false);
    expect(forced(from)).toHaveLength(1);
  }, 30_000);

  it('a pin on another major or another repository is refused by the step with nothing recreated', async () => {
    fake.pullTo = NEW;
    fake.versions['sha256:new'] = '16.6';
    fake.versions['sha256:old'] = '15.8';
    let from = fake.calls.length;
    const major = await post({ which: 'main', confirm: true });
    expect(major.body).toEqual({ success: false, error: `The database container ${DB} runs PostgreSQL 15.8, and postgres:16-alpine is another major version, which cannot open the data in b1-fleet-postgres-data; nothing was changed` });
    expect(composeCalls(from, 'up')).toEqual([]);
    fake.versions['sha256:old'] = '16.4';
    const mongo = `mongo@sha256:${'d'.repeat(64)}`;
    fake.images['sha256:old'] = { id: 'sha256:old', digests: [mongo] };
    setRecord({ image: mongo });
    from = fake.calls.length;
    const repo = await post({ which: 'main', confirm: true });
    expect(repo.body).toEqual({ success: false, error: `The database container ${DB} runs mongo@sha256:${'d'.repeat(12)}, an image of another repository than postgres:16-alpine, so the manager does not move it to postgres:16-alpine; nothing was changed` });
    expect(composeCalls(from, 'up')).toEqual([]);
  }, 30_000);

  it('back is true when the previous image answers again and false when it does not', async () => {
    fake.pullTo = NEW;
    fake.versions['sha256:new'] = '16.6';
    fake.unready = ['sha256:new'];
    const one = await post({ which: 'main', confirm: true });
    expect(one.body).toMatchObject({ success: false, restarted: true, back: true });
    fake.unready = [DB];
    const two = await post({ which: 'main', confirm: true });
    expect(two.body).toMatchObject({ success: false, restarted: true, back: false });
    expect(two.body.error).toContain('gave no answer either');
  }, 30_000);
});

describe('NM100 the image step and its records', () => {
  it('a database with no container and no recorded image moves from the image its own compose service names, not from another one', async () => {
    const F_REF = `postgres@sha256:${'f'.repeat(64)}`;
    fake.images['sha256:f'] = { id: 'sha256:f', digests: [F_REF] };
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    const other = { image: F_REF, container_name: 'b1-other', labels: { 'managed-by': 'discord-bot-manager', 'service-type': 'database' } };
    fs.writeFileSync(composeFile(), YAML.stringify({ ...c, services: { other, ...c.services } }));
    setRecord({ image: undefined });
    delete fake.containers[DB];
    const asked = await post({ which: 'main' });
    expect(asked).toMatchObject({ status: 200, body: { success: true, from: { image: D_REF, version: '16.4' } } });
  }, 30_000);

  it('a bot that hosts no database is told so by the question and by the step, with no docker call', async () => {
    const reg = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
    delete reg.instances.b1.fleetDb;
    fs.writeFileSync(registryPath(), JSON.stringify(reg));
    const from = fake.calls.length;
    const refusal = { status: 409, body: { success: false, error: 'This bot hosts no managed database on this machine; nothing was changed' } };
    expect(await post({ which: 'main' })).toEqual(refusal);
    expect(await post({ which: 'main', confirm: true })).toEqual(refusal);
    expect(fake.calls.slice(from)).toEqual([]);
  }, 30_000);

  it('a compose with no service for the database fails the step, restarts nothing and puts the record back', async () => {
    fake.pullTo = NEW;
    fake.versions['sha256:new'] = '16.6';
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    delete c.services['fleet-postgres'];
    for (const s of Object.values(c.services) as any[]) if (Array.isArray(s.depends_on)) s.depends_on = s.depends_on.filter((x: string) => x !== 'fleet-postgres');
    fs.writeFileSync(composeFile(), YAML.stringify(c));
    const from = fake.calls.length;
    expect(await post({ which: 'main', confirm: true })).toEqual({
      status: 409, body: { success: false, error: `The database service could not be rewritten (the deployed compose has no service for ${DB}); nothing was restarted` },
    });
    expect(stored().fleetDb.image).toBe(D_REF);
    expect(composeCalls(from, 'up')).toEqual([]);
  }, 30_000);
});

describe('NM74 the image step during a shutdown', () => {
  it('refuses with the shutdown text, nothing pulled or recreated', async () => {
    fake.pullTo = NEW;
    containerManager.beginShutdown();
    const from = fake.calls.length;
    expect((await post({ which: 'main' })).body).toEqual({ success: false, error: containerManager.SHUTDOWN_REFUSAL });
    expect((await post({ which: 'main', confirm: true })).body).toEqual({ success: false, error: containerManager.SHUTDOWN_REFUSAL });
    expect(fake.calls.slice(from)).toEqual([]);
  }, 30_000);
});
