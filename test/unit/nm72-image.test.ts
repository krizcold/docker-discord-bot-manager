import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM72: the database image moves only through POST /api/bots/:id/database/image. It pulls the tag, says what it moves
// from and to, recreates the one database container on a new digest, and puts it back when it does not answer.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm72-image-'));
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
import * as path from 'path';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { DB_IMAGE_TIMING } from '../../src/instance/dbImage';
import * as dbPin from '../../src/instance/dbImagePin';
import { composeCalls, DIGEST_D, DIGEST_E, fake } from './nm72-fake';
import { botFiles, DB, D_REF, E_REF } from './nm72-bot';

const { registryPath, stored, services, composeFile, setRecord, reset, runningBot } = botFiles(h);
const router = createBotRoutes({ clients: new Set() } as any);
const post = async (body: unknown): Promise<{ status: number; body: any }> => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/database/image' && l.route.methods.post);
  if (!layer) throw new Error('no route');
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1' }, query: {}, body, headers: {} }, res);
  return { status: res.statusCode, body: res.body };
};
const NEW = { id: 'sha256:new', digests: [E_REF] };
const forced = (from: number) => composeCalls(from, 'up').filter(c => c.includes('--force-recreate'));

beforeEach(async () => {
  reset();
  Object.assign(DB_IMAGE_TIMING, { readyMs: 2000, pauseMs: 20 });
  await runningBot();
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM72 Update database image', () => {
  it('a newer build: the question names both versions and restarts nothing; the step pins, recreates once and records the previous image', async () => {
    fake.pullTo = NEW;
    fake.versions['sha256:new'] = '16.6';
    const created = fake.containers[DB].created;
    let from = fake.calls.length;
    const asked = await post({ which: 'main' });
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ success: true, container: DB, from: { image: D_REF, version: '16.4' }, to: { image: E_REF, version: '16.6' }, same: false, bots: ['B1'] });
    expect(fake.calls.slice(from)).toContain('pull postgres:16-alpine');
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(fake.containers[DB].created).toBe(created);
    from = fake.calls.length;
    const log = vi.spyOn(containerManager.getBotLogCollector('b1'), 'addLog');
    const done = await post({ which: 'main', confirm: true });
    expect(done.body).toMatchObject({ success: true, restarted: true });
    expect(fake.calls.slice(from)).toContain('pull postgres:16-alpine');
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(services()['fleet-postgres'].image).toBe(E_REF);
    expect(stored().fleetDb).toMatchObject({ image: E_REF, previousImage: D_REF });
    expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:new', state: 'running' });
    const lines = log.mock.calls.map(c => String(c[0]));
    expect(lines).toContain(`[Database] Updating the database image of ${DB} from PostgreSQL 16.4 (postgres@sha256:${'d'.repeat(12)}) to PostgreSQL 16.6 (postgres@sha256:${'e'.repeat(12)}); this restarts the database container ${DB}, and every bot that uses it loses its connection until it answers`);
    expect(lines).toContain(`[Database] The database container ${DB} runs PostgreSQL 16.6 (postgres@sha256:${'e'.repeat(12)}) and answers; the database containers on other machines keep their own images`);
  }, 30_000);

  it('the same build restarts nothing and says so', async () => {
    const created = fake.containers[DB].created;
    const from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true });
    expect(r.body).toEqual({ success: true, restarted: false, message: `The database container ${DB} already runs the newest postgres:16-alpine on this machine (PostgreSQL 16.4); nothing was restarted` });
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(fake.containers[DB].created).toBe(created);
    expect(stored().fleetDb.image).toBe(D_REF);
    expect(stored().fleetDb.previousImage).toBeUndefined();
  }, 30_000);

  it('a database that does not answer on the new build is started again on the previous digest', async () => {
    fake.pullTo = NEW;
    fake.versions['sha256:new'] = '16.6';
    fake.unready = ['sha256:new'];
    const from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ success: false, restarted: true, back: true, error:`The database container ${DB} did not answer within 2 seconds on PostgreSQL 16.6, so it was started again on PostgreSQL 16.4 (postgres@sha256:${'d'.repeat(12)}); its data stays on the volume ${'b1-fleet-postgres-data'}` });
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres', 'up -d --no-deps --force-recreate fleet-postgres']);
    expect(services()['fleet-postgres'].image).toBe(D_REF);
    expect(stored().fleetDb.image).toBe(D_REF);
    expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:old', state: 'running' });
  }, 30_000);

  it('another major version is refused with nothing changed', async () => {
    fake.pullTo = NEW;
    fake.versions['sha256:new'] = '17.2';
    const from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true });
    expect(r.body).toEqual({ success: false, error: 'postgres:16-alpine on this machine is PostgreSQL 17.2, which cannot open the data in b1-fleet-postgres-data; nothing was changed' });
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(stored().fleetDb.image).toBe(D_REF);
  }, 30_000);

  it('a database whose image has no digest anywhere is refused before the pull, with nothing changed', async () => {
    setRecord({ image: undefined });
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    c.services['fleet-postgres'].image = 'postgres:16-alpine';
    fs.writeFileSync(composeFile(), YAML.stringify(c));
    fake.images['sha256:old'] = { id: 'sha256:old', digests: [] };
    fake.images['postgres:16-alpine'] = { id: 'sha256:old', digests: [] };
    fake.pullTo = NEW;
    const created = fake.containers[DB].created;
    const from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true });
    expect(r).toEqual({ status: 409, body: { success: false, error: `The manager cannot name the image the database container ${DB} runs by a registry digest (its image has no registry digest on this machine), so it could not start it again on that image if the new one failed; nothing was changed` } });
    expect(fake.calls.slice(from).filter(x => x.startsWith('pull '))).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(fake.containers[DB]).toMatchObject({ created, imageId: 'sha256:old' });
    expect(services()['fleet-postgres'].image).toBe('postgres:16-alpine');
    expect(stored().fleetDb.image).toBeUndefined();
  }, 30_000);

  it('a bot with no copy here is refused for the standby with nothing changed', async () => {
    const from = fake.calls.length;
    const r = await post({ which: 'standby', confirm: true });
    expect(r).toEqual({ status: 409, body: { success: false, error: 'This bot holds no copy of a database on this machine; nothing was changed' } });
    expect(fake.calls.slice(from)).toEqual([]);
  }, 30_000);
});

describe('NM72 Update database image of a generated database (mongo)', () => {
  it('pulls mongo:7, recreates only the mongo container on the new digest, and checks it with its own engine', async () => {
    reset();
    fs.rmSync(path.join(h.repo, 'docker-compose.yml'));
    fs.writeFileSync(path.join(h.repo, 'package.json'), JSON.stringify({ name: 'g', dependencies: { mongodb: '6.0.0' } }));
    fs.mkdirSync(path.join(h.dir, 'bots', 'b1', 'env'), { recursive: true });
    fs.writeFileSync(registryPath(), JSON.stringify({ instances: { b1: {
      id: 'b1', sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: 'https://github.com/x/generated-bot',
      envVars: {}, lastBuiltCommit: 'f'.repeat(40), updateToken: 'tok-b1-0123456789', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
    } } }));
    envManager.setEnvVars('b1', {});
    const M_D = `mongo@sha256:${DIGEST_D}`;
    const M_E = `mongo@sha256:${DIGEST_E}`;
    fake.images['mongo:7'] = { id: 'sha256:m1', digests: [M_D] };
    fake.images['sha256:m1'] = { id: 'sha256:m1', digests: [M_D] };
    fake.versions['sha256:m1'] = '7.0.12';
    expect((await containerManager.buildBot('b1')).success).toBe(true);
    expect((await containerManager.startBot('b1')).success).toBe(true);
    expect(services().mongo.image).toBe(M_D);
    const name = services().mongo.container_name;
    const app = { ...fake.containers[Object.keys(fake.containers).find(n => n !== name)!] };
    fake.pullTo = { id: 'sha256:m2', digests: [M_E] };
    fake.versions['sha256:m2'] = '7.0.14';
    let from = fake.calls.length;
    const asked = await post({ service: 'mongo' });
    expect(asked.body).toMatchObject({ success: true, container: name, from: { image: M_D, version: '7.0.12' }, to: { image: M_E, version: '7.0.14' }, same: false, bots: ['B1'] });
    expect(fake.calls.slice(from)).toContain('pull mongo:7');
    expect(composeCalls(from, 'up')).toEqual([]);
    from = fake.calls.length;
    const done = await post({ service: 'mongo', confirm: true });
    expect(done.body).toEqual({ success: true, restarted: true, message: `The database container ${name} runs MongoDB 7.0.14 (mongo@sha256:${'e'.repeat(12)}) and answers; the database containers on other machines keep their own images` });
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate mongo']);
    expect(fake.calls.slice(from).some(x => x.startsWith(`exec ${name} mongosh`))).toBe(true);
    expect(services().mongo.image).toBe(M_E);
    expect(fake.containers[name]).toMatchObject({ imageId: 'sha256:m2', state: 'running' });
    expect(fake.containers[Object.keys(fake.containers).find(n => n !== name)!]).toEqual(app);
  }, 30_000);

  it('a service the manager did not write as a database is refused with nothing changed', async () => {
    const from = fake.calls.length;
    const r = await post({ service: 'app', confirm: true });
    expect(r).toEqual({ status: 409, body: { success: false, error: 'This bot has no database service app that the manager wrote; nothing was changed' } });
    expect(fake.calls.slice(from).filter(x => x.startsWith('pull ') || x.startsWith('compose '))).toEqual([]);
  }, 30_000);
});

describe('NM109 what docker says about a database container and its image', () => {
  const TAG = 'postgres:16-alpine';
  const KEY_FORMAT = '{{index .Config.Labels "com.docker.compose.service"}}';
  /** One try: the wait before a second one is as long as the whole time given. */
  const ONE_TRY = { readyMs: 1000, pauseMs: 1000 };
  /** Docker's answer to the reads that ask for this format; such a call is not in fake.calls. */
  const says = (format: string, out: string) => {
    fake.extra = (cmd, args) => (cmd === 'docker' && args.includes(format) ? { code: 0, out, err: '' } : undefined);
  };
  const box = (name: string, image: string) => {
    fake.containers[name] = { project: 'x', service: 'db', image, imageId: 'sha256:x', state: 'running', created: ++fake.seq, def: '{}' };
  };

  it('a container docker names no image for is refused by the image step, with that reason and nothing changed', async () => {
    says('{{.Image}}', '');
    const from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true });
    expect(r).toEqual({ status: 409, body: { success: false, error: `The manager cannot name the image the database container ${DB} runs by a registry digest (docker did not answer: docker named no image for ${DB}), so it could not start it again on that image if the new one failed; nothing was changed` } });
    expect(composeCalls(from, 'up')).toEqual([]);
  }, 30_000);

  it('an existing container whose image is gone from the machine is not pinned to the build its tag names now', async () => {
    fake.containers[DB].imageId = 'sha256:lost';
    fake.images[TAG] = NEW;
    expect(await dbPin.resolveCompanionImage({ containerName: DB, tag: TAG })).toEqual({ image: TAG, pinned: false, source: 'none' });
  });

  it('the image id is the first line of the answer, without the space at its end', async () => {
    says('{{.Image}}', 'sha256:old \nsecond line');
    expect(await dbPin.runningImageDigest(DB, 'postgres')).toEqual({ digest: D_REF });
  });

  it("a missing tag that cannot be pulled is an error with docker's last line", async () => {
    delete fake.images[TAG];
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'pull' ? { code: 1, out: '', err: 'Error response from daemon:\ntoomanyrequests' } : undefined);
    expect(await dbPin.tagDigest(TAG)).toEqual({ error: `could not pull ${TAG}: toomanyrequests` });
  });

  it('the compose service key is read from the label of the container', async () => {
    fake.containers[DB].service = 'fleet-postgres-replica';
    const from = fake.calls.length;
    expect(await dbPin.containerServiceKey(DB)).toBe('fleet-postgres-replica');
    expect(fake.calls.slice(from)).toEqual([`container inspect -f ${KEY_FORMAT} ${DB}`]);
  });

  it.each([
    ['no value', '<no value>'],
    ['nothing', ''],
  ])('a container without the compose label has no service key: docker answers %s', async (_name, out) => {
    says(KEY_FORMAT, out);
    expect(await dbPin.containerServiceKey(DB)).toBeNull();
  });

  it('an empty answer for the state of a container is no answer, not a stopped container', async () => {
    says('{{.State.Status}}', '');
    expect(await dbPin.containerState(DB)).toBeNull();
  });

  it('a container docker is restarting counts as running, an exited one as stopped', async () => {
    fake.containers[DB].state = 'restarting';
    expect(await dbPin.containerState(DB)).toBe('running');
    fake.containers[DB].state = 'exited';
    expect(await dbPin.containerState(DB)).toBe('stopped');
  });

  it('an image of no known database engine has no server version, and docker is not asked', async () => {
    const from = fake.calls.length;
    expect(await dbPin.serverVersion('redis:7')).toBeNull();
    expect(fake.calls.slice(from)).toEqual([]);
  });

  it("the version comes from the image's own server binary, in a container that is removed and with no pull", async () => {
    const from = fake.calls.length;
    expect(await dbPin.serverVersion(D_REF)).toBe('16.4');
    expect(fake.calls.slice(from)).toEqual([`run --rm --pull never --entrypoint postgres ${D_REF} --version`]);
  });

  it.each([
    ['with its user and database', { user: 'u1', db: 'd1' }, ' -U u1 -d d1'],
    ['with no user or database known', {}, ''],
  ])('PostgreSQL is asked over TCP whether it answers, %s', async (_name, who, tail) => {
    const from = fake.calls.length;
    expect(await dbPin.engineReady(DB, 'postgres', who, ONE_TRY)).toBe(true);
    expect(fake.calls.slice(from)).toEqual([`exec ${DB} pg_isready -h 127.0.0.1${tail}`]);
  });

  it('MongoDB is asked with a ping through mongosh whether it answers', async () => {
    box('x-mongo', 'mongo:7');
    const from = fake.calls.length;
    expect(await dbPin.engineReady('x-mongo', 'mongo', {}, ONE_TRY)).toBe(true);
    expect(fake.calls.slice(from)).toEqual(["exec x-mongo mongosh --quiet --eval db.adminCommand('ping').ok"]);
  });

  it('MariaDB is asked over TCP with mariadb-admin whether it answers', async () => {
    box('x-mariadb', 'mariadb:11');
    const from = fake.calls.length;
    expect(await dbPin.engineReady('x-mariadb', 'mariadb', {}, ONE_TRY)).toBe(true);
    expect(fake.calls.slice(from)).toEqual(['exec x-mariadb mariadb-admin ping -h 127.0.0.1 --silent']);
  });

  it('an engine with no known check gets no answer, and docker is not asked', async () => {
    box('x-redis', 'redis:7');
    const from = fake.calls.length;
    expect(await dbPin.engineReady('x-redis', 'redis', {}, ONE_TRY)).toBeNull();
    expect(fake.calls.slice(from)).toEqual([]);
  });
});
