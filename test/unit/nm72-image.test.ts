import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { DB_IMAGE_TIMING, previewDatabaseImage } from '../../src/instance/dbImage';
import * as dbPin from '../../src/instance/dbImagePin';
import { COMPANION_URL } from './migrate-fake';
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

describe('NM111 the image written into the deployed compose', () => {
  const NO_SERVICE = { error: `the deployed compose has no service for ${DB}` };
  const write = () => containerManager.setDeployedServiceImage('b1', DB, E_REF);
  const text = () => fs.readFileSync(composeFile(), 'utf-8');
  const editServices = (fn: (services: Record<string, any>) => Record<string, any>) => {
    const c = YAML.parse(text());
    c.services = fn(c.services);
    fs.writeFileSync(composeFile(), YAML.stringify(c, { lineWidth: 0 }));
  };

  it('an empty compose is answered as one with no service for the database', () => {
    fs.writeFileSync(composeFile(), '');
    expect(write()).toEqual(NO_SERVICE);
  });

  it('a service with no body before the database is passed over', () => {
    editServices(({ 'fleet-postgres': db, ...rest }) => ({ ...rest, side: null, 'fleet-postgres': db }));
    expect(write()).toMatchObject({ appName: 'b1', service: 'fleet-postgres' });
    expect(services()['fleet-postgres'].image).toBe(E_REF);
  });

  it.each(['fleet-postgres;id', '$(id)fleet-postgres'])('a database service under the key %s, which holds shell characters, is refused and the file is left as it is', (key) => {
    editServices(({ 'fleet-postgres': db, ...rest }) => ({ ...rest, [key]: db }));
    const before = text();
    expect(write()).toEqual(NO_SERVICE);
    expect(text()).toBe(before);
  });

  it('a long text elsewhere in the file stays on one line', () => {
    const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
    editServices(s => ({ ...s, side: { image: 'busybox', command: long } }));
    expect(write()).toMatchObject({ service: 'fleet-postgres' });
    expect(text()).toContain(`command: ${long}\n`);
    expect(services()['fleet-postgres'].image).toBe(E_REF);
  });

  it('a file that names the image already is not written again', () => {
    expect(write()).toMatchObject({ service: 'fleet-postgres' });
    fs.utimesSync(composeFile(), 1_000_000, 1_000_000);
    expect(write()).toMatchObject({ service: 'fleet-postgres' });
    expect(fs.statSync(composeFile()).mtimeMs).toBe(1_000_000_000);
  });
});

describe('NM110 what the image step refuses, and the bots its question names', () => {
  const REPLICA = 'b1-fleet-postgres-replica';
  const COPY = { containerName: REPLICA, volume: 'b1-fleet-postgres-replica-data', user: 'smdb', db: 'smdb', slot: 's1', primaryHost: 'main.invalid', primaryPort: 5432, certHost: REPLICA, image: D_REF, definitionVersion: 1 };
  const SEED = { purpose: 'provision', phase: 'seeding', startedAt: 1, updatedAt: 1, primaryHost: 'main.invalid', primaryPort: 5432, slot: 's1' };
  const OURS = { 'managed-by': 'discord-bot-manager', 'service-type': 'database' };
  const M_D = `mongo@sha256:${DIGEST_D}`;
  const M_E = `mongo@sha256:${DIGEST_E}`;
  const editBot = (fn: (b1: any, all: Record<string, any>) => void) => {
    const reg = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
    fn(reg.instances.b1, reg.instances);
    fs.writeFileSync(registryPath(), JSON.stringify(reg));
  };
  const addService = (key: string, svc: Record<string, unknown>) => {
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    c.services[key] = svc;
    fs.writeFileSync(composeFile(), YAML.stringify(c));
  };
  /** A second database of b1 with no container and no volume; the image it runs is read from its service. */
  const addMongo = () => {
    fake.images['sha256:m1'] = { id: 'sha256:m1', digests: [M_D] };
    fake.images['mongo:7'] = fake.images['sha256:m1'];
    fake.versions['sha256:m1'] = '7.0.12';
    addService('mongo', { image: M_D, container_name: 'b1-mongo', labels: OURS });
  };
  const addSharer = () => {
    editBot((b1, all) => {
      const { fleetDb: _own, ...rest } = b1;
      all.b2 = { ...rest, id: 'b2', sanitizedName: 'b2', displayName: 'B2', titleName: 'B2', updateToken: 'tok-b2-0123456789' };
    });
    fs.mkdirSync(path.join(h.dir, 'bots', 'b2', 'env'), { recursive: true });
    envManager.setEnvVars('b2', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: COMPANION_URL });
  };
  const refused = (error: string) => ({ status: 409, body: { success: false, error } });
  const refusedWithNoCall = async (body: unknown, error: string) => {
    const from = fake.calls.length;
    expect(await post(body)).toEqual(refused(error));
    expect(fake.calls.slice(from)).toEqual([]);
  };

  it("the bot's managed database named by its service key is refused as the managed database", async () => {
    await refusedWithNoCall({ service: 'fleet-postgres', confirm: true }, "The database service fleet-postgres is this bot's managed database; choose it as such; nothing was changed");
  }, 30_000);

  it("the bot's copy named by its service key is refused as a copy of a database", async () => {
    editBot(b => { b.fleetDbReplica = { ...COPY }; });
    addService('fleet-postgres-replica', { image: D_REF, container_name: REPLICA });
    await refusedWithNoCall({ service: 'fleet-postgres-replica', confirm: true }, "The database service fleet-postgres-replica is this bot's copy of a database; choose it as such; nothing was changed");
  }, 30_000);

  it('a labelled service on an image the manager does not write is refused by the name of that image', async () => {
    addService('cache', { image: 'redis:7', container_name: 'b1-redis', labels: OURS });
    await refusedWithNoCall({ service: 'cache', confirm: true }, 'The database service cache runs redis:7, which the manager does not write; nothing was changed');
  }, 30_000);

  it('a database service with no volume is called by its container where the refusal names its data', async () => {
    addMongo();
    fake.pullTo = { id: 'sha256:m2', digests: [M_E] };
    fake.versions['sha256:m2'] = '8.0.1';
    expect(await post({ service: 'mongo', confirm: true })).toEqual(refused('mongo:7 on this machine is MongoDB 8.0.1, which cannot open the data in the volume of b1-mongo; nothing was changed'));
  }, 30_000);

  it.each([
    ['short', 'b1-mongo-data:/data/db'],
    ['long', { type: 'volume', source: 'b1-mongo-data', target: '/data/db' }],
  ])('NM111: a database service with its volume in the %s form has that volume named where the refusal names its data', async (_form, volume) => {
    addMongo();
    addService('mongo', { ...services().mongo, volumes: [volume] });
    fake.pullTo = { id: 'sha256:m2', digests: [M_E] };
    fake.versions['sha256:m2'] = '8.0.1';
    expect(await post({ service: 'mongo', confirm: true })).toEqual(refused('mongo:7 on this machine is MongoDB 8.0.1, which cannot open the data in b1-mongo-data; nothing was changed'));
  }, 30_000);

  it('a bot that does not exist is answered with that reason', async () => {
    expect(await previewDatabaseImage('nobody', 'main')).toEqual({ success: false, error: 'Bot not found' });
  }, 30_000);

  it("NM113: the question is refused while another bot's data migration is open on the same database", async () => {
    addSharer();
    editBot((_b1, all) => {
      all.b2.migrate = { to: 'postgres', from: 'file', destination: null, companion: true, jobId: 'mgr-c1', jobIds: ['mgr-c1'], posted: true, started: 1, kept: 0, phase: 'following', loginOpened: false, openedAt: 'x', text: 't', sharers: ['b1'], sharersStopped: [] };
    });
    await refusedWithNoCall({ which: 'main' }, "B2's data migration to Postgres is open on the database this bot uses, so this bot's database setup cannot change until that migration ends; nothing was changed");
  }, 30_000);

  it.each([
    ['a text with a space', 'a b'],
    ['a number', 7],
  ])('NM113: a service that is no service name is a bad request and starts nothing: %s', async (_name, service) => {
    const from = fake.calls.length;
    expect(await post({ service, confirm: true })).toEqual({ status: 400, body: { success: false, error: "service must name a database service of the bot's compose" } });
    expect(fake.calls.slice(from)).toEqual([]);
  }, 30_000);

  it('NM113: the route answers a bot that does not exist as not found', async () => {
    editBot((_b1, all) => { delete all.b1; });
    expect(await post({ which: 'main' })).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
  }, 30_000);

  it('NM113: a step that throws is answered as a server error with the reason', async () => {
    const broken = vi.spyOn(containerManager, 'getBot').mockImplementation(() => { throw new Error('registry broke'); });
    try {
      expect(await post({ which: 'main' })).toEqual({ status: 500, body: { success: false, error: 'Error: registry broke' } });
    } finally {
      broken.mockRestore();
    }
  }, 30_000);

  it('a main database whose removal did not finish is refused with the time it began', async () => {
    setRecord({ retiringAt: '2026-12-01T00:00:00.000Z' });
    await refusedWithNoCall({ which: 'main', confirm: true }, 'The fleet database of this instance was being removed (since 2026-12-01T00:00:00.000Z) and the removal did not finish, so its volume may already be gone and a start would create an empty database in its place. Run the decommission or the re-seed again to finish it; nothing was changed');
  }, 30_000);

  it('a main database handed to another machine is refused with the name of that machine', async () => {
    setRecord({ handover: { mode: 'push', phase: 'done', at: '2026-12-01T00:00:00.000Z', machine: 'm2' } });
    await refusedWithNoCall({ which: 'main', confirm: true }, 'This machine handed its main database to m2; the database stays stopped until it rejoins as a copy or the hand-over is cancelled; nothing was changed');
  }, 30_000);

  it('a copy cleared for a re-seed is refused', async () => {
    editBot(b => { b.fleetDbReplica = { ...COPY, copyCleared: true }; });
    await refusedWithNoCall({ which: 'standby' }, 'The copy on this machine was cleared for a re-seed that has not finished, so there is no database container to update; nothing was changed');
  }, 30_000);

  it('a copy that is being seeded is refused', async () => {
    editBot(b => { b.fleetDbReplica = { ...COPY }; b.fleetDbReplicaSeed = SEED; });
    await refusedWithNoCall({ which: 'standby' }, 'The copy on this machine is being seeded; nothing was changed');
  }, 30_000);

  it('a copy whose seed is parked is not refused', async () => {
    editBot(b => { b.fleetDbReplica = { ...COPY }; b.fleetDbReplicaSeed = { ...SEED, parked: true }; });
    expect(await post({ which: 'standby' })).toMatchObject({ status: 200, body: { success: true, container: REPLICA, from: { image: D_REF, version: '16.4' }, same: true } });
  }, 30_000);

  it('another database of the bot is not refused for its cleared copy', async () => {
    addMongo();
    editBot(b => { b.fleetDbReplica = { ...COPY, copyCleared: true }; });
    expect(await post({ service: 'mongo' })).toMatchObject({ status: 200, body: { success: true, container: 'b1-mongo', from: { image: M_D, version: '7.0.12' }, same: true } });
  }, 30_000);

  it.each([
    ['whose service names a digest of another repository', `mongo@sha256:${DIGEST_D}`],
    ['whose service names a tag', 'postgres:16-alpine'],
  ])('a database with no container and no recorded image, %s, is refused with the missing container as the reason', async (_name, image) => {
    setRecord({ image: undefined });
    delete fake.containers[DB];
    addService('fleet-postgres', { ...services()['fleet-postgres'], image });
    expect(await post({ which: 'main', confirm: true })).toEqual(refused(`The manager cannot name the image the database container ${DB} runs by a registry digest (its container does not exist; start the bot first), so it could not start it again on that image if the new one failed; nothing was changed`));
  }, 30_000);

  it('the question about the managed database names every bot that uses it', async () => {
    addSharer();
    expect((await post({ which: 'main' })).body.bots).toEqual(['B1', 'B2']);
  }, 30_000);

  it('NM183: the question says why it cannot name the other bots while the list of bots does not read', async () => {
    addSharer();
    const real = dbPin.tagDigest;
    vi.spyOn(dbPin, 'tagDigest').mockImplementation(async tag => { const r = await real(tag); fs.writeFileSync(registryPath(), '{ not json'); return r; });
    const asked = await previewDatabaseImage('b1', 'main');
    expect(asked).toMatchObject({ success: true, bots: ['B1'], unlisted: expect.stringMatching(/^The instance registry \(instances\.json\) cannot be read/) });
  }, 30_000);

  it('the question about another database of the bot leaves out the bots that share its managed database', async () => {
    addMongo();
    addSharer();
    expect((await post({ service: 'mongo' })).body).toMatchObject({ success: true, container: 'b1-mongo', bots: ['B1'] });
  }, 30_000);

  describe('the copies its question names, and what the step does and logs', () => {
    const TAG = 'postgres:16-alpine';
    const D12 = `postgres@sha256:${'d'.repeat(12)}`;
    const E12 = `postgres@sha256:${'e'.repeat(12)}`;
    const NO_DIGEST = `${TAG} on this machine has no registry digest, so the manager cannot pin the database to it; nothing was changed`;
    const COPIES = { replication: { role: 'smdb_join', password: 'j', hostPort: 5433, publicHost: 'db.example.test', certHost: 'db.example.test' } };
    const step = () => post({ which: 'main', confirm: true });
    const newer = () => {
      fake.pullTo = NEW;
      fake.versions['sha256:new'] = '16.6';
    };
    /** Docker's answer to the first recreate; the second one, which puts the previous image back, runs on the fake. */
    const failFirstUp = (how: () => { code: number; out: string; err: string }) => {
      let first = true;
      fake.extra = (_cmd, args) => {
        if (!first || !args.includes('--force-recreate')) return undefined;
        first = false;
        return how();
      };
    };
    const dropService = () => {
      const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
      delete c.services['fleet-postgres'];
      for (const s of Object.values(c.services) as any[]) if (Array.isArray(s.depends_on)) s.depends_on = s.depends_on.filter((x: string) => x !== 'fleet-postgres');
      fs.writeFileSync(composeFile(), YAML.stringify(c));
    };
    const botLog = () => {
      const log = vi.spyOn(containerManager.getBotLogCollector('b1'), 'addLog');
      return () => log.mock.calls.map(c => String(c[0]));
    };
    const putBack = (reason: string) => `The database container ${DB} did not start on PostgreSQL 16.6 (${reason}), so it was started again on PostgreSQL 16.4 (${D12}); its data stays on the volume b1-fleet-postgres-data`;

    afterEach(() => { vi.restoreAllMocks(); });

    it("a tag docker does not answer for is refused with docker's own error", async () => {
      fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'image' && args.includes('{{json .RepoDigests}}') && args[args.length - 1] === TAG
        ? { code: 1, out: '', err: 'Cannot connect to the Docker daemon' } : undefined);
      const from = fake.calls.length;
      expect(await step()).toEqual(refused(`${TAG} on this machine has no registry digest (Cannot connect to the Docker daemon), so the manager cannot pin the database to it; nothing was changed`));
      expect(composeCalls(from, 'up')).toEqual([]);
    }, 30_000);

    it('a pulled build with no registry digest is refused with that reason', async () => {
      fake.pullTo = { id: 'sha256:new', digests: [] };
      const from = fake.calls.length;
      expect(await step()).toEqual(refused(NO_DIGEST));
      expect(composeCalls(from, 'up')).toEqual([]);
    }, 30_000);

    it('the question about a main database with copies says to update the copies first', async () => {
      setRecord(COPIES);
      expect((await post({ which: 'main' })).body).toMatchObject({ success: true, container: DB, copiesFirst: true });
    }, 30_000);

    it('the question about another database of the bot does not speak of the copies of its main', async () => {
      setRecord(COPIES);
      addMongo();
      expect((await post({ service: 'mongo' })).body).toMatchObject({ success: true, container: 'b1-mongo', copiesFirst: false });
    }, 30_000);

    it('a build whose version cannot be read is called an unread version', async () => {
      fake.extra = (_cmd, args) => (args.includes('--version') ? { code: 1, out: '', err: 'x' } : undefined);
      expect((await step()).body).toEqual({ success: true, restarted: false, message: `The database container ${DB} already runs the newest ${TAG} on this machine (an unread PostgreSQL version); nothing was restarted` });
    }, 30_000);

    it('the bot log of a main database with copies says to update the copies first', async () => {
      setRecord(COPIES);
      newer();
      const lines = botLog();
      expect((await step()).body).toMatchObject({ success: true, restarted: true });
      expect(lines()).toContain(`[Database] Updating the database image of ${DB} from PostgreSQL 16.4 (${D12}) to PostgreSQL 16.6 (${E12}); this restarts the database container ${DB}, and every bot that uses it loses its connection until it answers; update the copies on the other machines first`);
    }, 30_000);

    it('the recreate of the database container is given five minutes', async () => {
      newer();
      expect((await step()).body).toMatchObject({ success: true, restarted: true });
      expect(fake.limits.filter(l => l.call.includes('--force-recreate')).map(l => l.timeout)).toEqual([300_000]);
    }, 30_000);

    it.each([
      ["docker's last line is the reason", () => ({ code: 1, out: '', err: 'Container b1-fleet-postgres Recreate\nError response from daemon: no space left on device\n' }), 'Error response from daemon: no space left on device'],
      ['a docker that could not be started is the reason', () => { throw new Error('spawn docker ENOMEM'); }, 'docker could not start (spawn docker ENOMEM)'],
      ['a docker that gave no text is still a failure', () => ({ code: 1, out: '', err: '' }), 'docker compose up failed'],
    ])('a recreate that fails puts the previous image back: %s', async (_name, how, reason) => {
      newer();
      failFirstUp(how);
      expect(await step()).toEqual({ status: 409, body: { success: false, restarted: true, back: true, error: putBack(reason) } });
      expect(services()['fleet-postgres'].image).toBe(D_REF);
      expect(stored().fleetDb.image).toBe(D_REF);
      expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:old', state: 'running' });
    }, 30_000);

    it('a put-back that fails too is answered with both reasons', async () => {
      newer();
      fake.upFail = /--force-recreate/;
      expect((await step()).body).toEqual({ success: false, restarted: true, back: false, error: `The database container ${DB} did not start on PostgreSQL 16.6 (compose up failed), and starting it again on PostgreSQL 16.4 (${D12}) failed (compose up failed); its data stays on the volume b1-fleet-postgres-data` });
    }, 30_000);

    it("the lines of the step are in the manager's own log too", async () => {
      const out = vi.spyOn(console, 'log').mockImplementation(() => {});
      await step();
      expect(out.mock.calls.map(c => String(c[0]))).toContain(`[Database] The database container ${DB} already runs the newest ${TAG} on this machine (PostgreSQL 16.4); nothing was restarted`);
    }, 30_000);

    it.each([
      ['is refused', () => { fake.pullTo = { id: 'sha256:new', digests: [] }; }, NO_DIGEST],
      ['cannot rewrite the database service', () => { newer(); dropService(); }, `The database service could not be rewritten (the deployed compose has no service for ${DB}); nothing was restarted`],
      ['puts the previous image back', () => { newer(); failFirstUp(() => ({ code: 1, out: '', err: 'no space left on device' })); }, putBack('no space left on device')],
    ])('the bot log has the reason when the step %s', async (_name, arrange, text) => {
      arrange();
      const lines = botLog();
      expect(await step()).toMatchObject({ status: 409, body: { success: false, error: text } });
      expect(lines()).toContain(`[Database] ${text}`);
    }, 30_000);

    describe('NM133: instances.json stops reading during the step', () => {
      const UNREAD = 'The instance registry \\(instances\\.json\\) cannot be read, so nothing was saved: a save would erase every bot it lists\\. Repair or replace instances\\.json \\([^)]*\\)\\.';
      const quoted = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const NOT_BACK = `the bot's record could not be changed back from PostgreSQL 16.6 (${E12}), so the next Build or Update writes that image into the bot's compose, and the database runs on it once its container is created again`;
      const BACK_UP = `The database container ${DB} did not answer within 2 seconds on PostgreSQL 16.6, so it was started again on PostgreSQL 16.4 (${D12}); its data stays on the volume b1-fleet-postgres-data`;
      const refusedLike = (pattern: string) => ({ status: 409, body: { success: false, error: expect.stringMatching(new RegExp(`^${pattern}$`)) } });
      /** From the call of `arm` on, the reads of instances.json that `broken` names (the first is 1) fail. */
      const failReads = (broken: (read: number) => boolean) => {
        let reads = -1;
        const state = storeFile.storeFileState;
        vi.spyOn(storeFile, 'storeFileState').mockImplementation(file => (
          reads >= 0 && file === registryPath() && broken(++reads) ? { kind: 'broken', error: 'EIO' } : state(file)));
        return () => { if (reads < 0) reads = 0; };
      };
      /** instances.json cannot be read while the step puts the record back on the old image; every other read goes through. */
      const failPutBack = () => {
        let within = false;
        const state = storeFile.storeFileState;
        vi.spyOn(storeFile, 'storeFileState').mockImplementation(file => (within && file === registryPath() ? { kind: 'broken', error: 'EIO' } : state(file)));
        const update = containerManager.updateCompanionRecord;
        vi.spyOn(containerManager, 'updateCompanionRecord').mockImplementation((botId, key, patch) => {
          within = (patch as { image?: string }).image === D_REF;
          try { return update(botId, key, patch); } finally { within = false; }
        });
      };
      /** Runs at the pull that names the new build, the last docker call before the record is written. */
      const atNaming = (fn: () => void) => {
        fake.extra = (_cmd, args) => { if (args[0] === 'pull' && args[args.length - 1] === E_REF) fn(); return undefined; };
      };
      beforeEach(newer);

      it('the file stays unreadable from the recreate on: the database runs again on the old image, and the answer tells once that the record was not changed back', async () => {
        fake.unready = ['sha256:new'];
        fake.onUp = () => fs.writeFileSync(registryPath(), '{ not json');
        const lines = botLog();
        const from = fake.calls.length;
        const r = await step();
        expect(r).toEqual({ status: 409, body: { success: false, restarted: true, back: true, error: expect.stringMatching(new RegExp(`^${quoted(`${BACK_UP}; ${NOT_BACK}`)}: ${UNREAD}$`)) } });
        expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres', 'up -d --no-deps --force-recreate fleet-postgres']);
        expect(services()['fleet-postgres'].image).toBe(D_REF);
        expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:old', state: 'running' });
        expect(lines().filter(l => l.includes(NOT_BACK))).toEqual([`[Database] ${r.body.error}`]);
      }, 30_000);

      it('only the read of the put-back fails: the same answer, and the next Build writes the new image again without recreating the database', async () => {
        fake.unready = ['sha256:new'];
        failPutBack();
        expect((await step()).body).toEqual({ success: false, restarted: true, back: true, error: expect.stringMatching(new RegExp(`^${quoted(`${BACK_UP}; ${NOT_BACK}`)}: ${UNREAD}$`)) });
        expect(services()['fleet-postgres'].image).toBe(D_REF);
        expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:old', state: 'running' });
        expect(stored().fleetDb).toMatchObject({ image: E_REF, previousImage: D_REF });
        expect((await containerManager.restartBot('b1')).success).toBe(true);
        expect(services()['fleet-postgres'].image).toBe(D_REF);
        expect((await containerManager.buildBot('b1')).success).toBe(true);
        expect(services()['fleet-postgres'].image).toBe(E_REF);
        expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:old', state: 'running' });
      }, 30_000);

      it('a put-back that fails too tells its reason and the record', async () => {
        fake.upFail = /--force-recreate/;
        fake.onUp = failReads(() => true);
        const r = await step();
        expect(r.body).toMatchObject({ success: false, restarted: true, back: false });
        expect(r.body.error).toContain(`failed (compose up failed); its data stays on the volume b1-fleet-postgres-data; ${NOT_BACK}: The instance registry`);
      }, 30_000);

      it('NM147: the file stops reading once the step was admitted: the answer names it, and docker is not asked', async () => {
        const real = containerManager.getBot;
        let reads = 0;
        // The step reads the bot once to admit it and once more to read the move.
        vi.spyOn(containerManager, 'getBot').mockImplementation(id => {
          if (++reads === 2) fs.writeFileSync(registryPath(), '{ not json');
          return real(id);
        });
        const from = fake.calls.length;
        expect(await previewDatabaseImage('b1', 'main')).toEqual({ success: false, error: expect.stringMatching(/^The instance registry \(instances\.json\) cannot be read.* Nothing was changed\.$/) });
        expect(reads).toBe(2);
        expect(fake.calls.slice(from)).toEqual([]);
      }, 30_000);

      it('the new image cannot be recorded: refused with nothing changed', async () => {
        atNaming(() => fs.writeFileSync(registryPath(), '{ not json'));
        const from = fake.calls.length;
        expect(await step()).toEqual(refusedLike(`The new image of the database container ${DB} could not be recorded, so nothing was changed: ${UNREAD}`));
        expect(composeCalls(from, 'up')).toEqual([]);
        expect(services()['fleet-postgres'].image).toBe(D_REF);
      }, 30_000);

      // The record's save reads the file twice; the third read is the compose rewrite's.
      it('only the read of the compose rewrite fails: refused with that reason, and the record is back on the old image', async () => {
        atNaming(failReads(read => read === 3));
        const from = fake.calls.length;
        expect(await step()).toEqual(refusedLike(`The database service could not be rewritten \\(${UNREAD}\\); nothing was restarted`));
        expect(composeCalls(from, 'up')).toEqual([]);
        expect(services()['fleet-postgres'].image).toBe(D_REF);
        expect(stored().fleetDb.image).toBe(D_REF);
      }, 30_000);

      it('the compose rewrite and the record after it both fail: the reason stands once', async () => {
        atNaming(failReads(read => read >= 3));
        const from = fake.calls.length;
        expect(await step()).toEqual(refusedLike(`The database service could not be rewritten \\(${UNREAD}\\); nothing was restarted; ${quoted(NOT_BACK)}`));
        expect(composeCalls(from, 'up')).toEqual([]);
        expect(services()['fleet-postgres'].image).toBe(D_REF);
      }, 30_000);
    });

    it('the recreated database is asked whether it answers with its own user and database', async () => {
      newer();
      const from = fake.calls.length;
      expect((await step()).body).toMatchObject({ success: true, restarted: true });
      expect(fake.calls.slice(from).filter(c => c.startsWith('exec '))).toEqual([`exec ${DB} pg_isready -h 127.0.0.1 -U smdb -d smdb`]);
    }, 30_000);
  });
});
