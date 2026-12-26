import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM75: a pinned database digest keeps a name of its own on containerd's image store, where a pull that moves the tag
// strips the old build's digest name unless a pull by digest named it. nm72-fake.ts with `containerd` on models that.
const h = vi.hoisted(() => {
  process.env.TZ = 'America/Sao_Paulo';
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm75-name-'));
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
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { DB_IMAGE_TIMING, pullDatabaseTag, tagPullClause } from '../../src/instance/dbImage';
import { breakRegistry, mendRegistry, reason } from './nm165-registry';
import * as dbPin from '../../src/instance/dbImagePin';
import { dbImageScheduleTick, settingFile, startDbImageSchedule, stopDbImageSchedule } from '../../src/instance/dbImageSchedule';
import { composeCalls, DIGEST_D, fake } from './nm72-fake';
import { botFiles, DB, D_REF, E_REF } from './nm72-bot';
import { COMPANION_URL, FLEET_DB, SMDB } from './migrate-fake';

const { stored, services, setRecord, reset, runningBot } = botFiles(h);
const router = createBotRoutes({ clients: new Set() } as any);
const post = async (body: unknown, id = 'b1'): Promise<{ status: number; body: any }> => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/database/image' && l.route.methods.post);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id }, query: {}, body, headers: {} }, res);
  return { status: res.statusCode, body: res.body };
};

const F_REF = `postgres@sha256:${'f'.repeat(64)}`;
const newBuild = () => ({ id: 'sha256:new', digests: [E_REF] });
const at = (day: number, hh: number, mm = 0) => new Date(2026, 11, day, hh, mm).getTime();
const since = (from: number) => fake.calls.slice(from);
const pullsSince = (from: number) => since(from).filter(c => c.startsWith('pull '));
const forced = (from: number) => composeCalls(from, 'up').filter(c => c.includes('--force-recreate'));
const short = (c: string) => `postgres@sha256:${c.repeat(12)}`;

/** The state Contabo was found in: the tag moved to another build and the database's build lost every name. */
function loseName(): typeof fake.images[string] {
  const old = fake.images['sha256:old'];
  old.digests = [];
  old.named = [];
  delete fake.images[D_REF];
  fake.images['postgres:16-alpine'] = newBuild();
  return old;
}

/** A pin written before NM75: its digest resolves only through its tag, so a move of the tag would strip it. */
function legacyPin(): void {
  for (const img of Object.values(fake.images)) if (img.digests.includes(D_REF)) img.named = [];
  delete fake.images[D_REF];
}

/** containerd names an image by its index digest: the database's build gets the digest as its image id. */
function containerdIds(): void {
  const img = fake.images['sha256:old'];
  img.id = `sha256:${DIGEST_D}`;
  fake.images[img.id] = img;
  fake.images['postgres:16-alpine'] = img;
  fake.versions[img.id] = '16.4';
  fake.containers[DB].imageId = img.id;
}

const lines: string[] = [];
beforeEach(async () => {
  reset();
  for (const f of fs.readdirSync(h.dir)) if (f.startsWith('db-image-updates.json')) fs.rmSync(path.join(h.dir, f), { recursive: true, force: true });
  Object.assign(DB_IMAGE_TIMING, { readyMs: 300, pauseMs: 10 });
  fake.containerd = true;
  await runningBot();
  fake.versions['sha256:new'] = '16.6';
  lines.length = 0;
  const keep = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM75 (a) the first pin names its digest', () => {
  it('the build pulls the pinned digest, and a later move of the tag leaves it resolvable', async () => {
    expect(fake.calls).toContain(`pull -q ${D_REF}`);
    expect(stored().fleetDb.image).toBe(D_REF);
    fake.pullTo = newBuild();
    expect(await dbPin.pullTag('postgres:16-alpine')).toBeNull();
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
    expect(await dbPin.serverVersion(D_REF)).toBe('16.4');
  }, 30_000);

  it('a pin whose name could not be made is still written, with a line saying so', async () => {
    reset();
    fake.containerd = true;
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'pull' && args.includes('-q') ? { code: 1, out: '', err: 'Error response from daemon: toomanyrequests' } : undefined);
    await runningBot();
    expect(lines).toContain(`[Database] The image ${short('d')} of ${DB} could not be given a name of its own on this machine (could not pull ${D_REF}: Error response from daemon: toomanyrequests); the manager tries again at its next start and before each pull that would move that tag, and until then a move of the tag by anything else can leave it without a name`);
  }, 30_000);
});

describe('NM75 (b) U names the new digest', () => {
  it('the step pulls the new digest by digest, and after a later tag move the way back to it still resolves', async () => {
    fake.pullTo = newBuild();
    let from = fake.calls.length;
    expect((await post({ which: 'main', confirm: true })).body).toMatchObject({ success: true, restarted: true });
    expect(pullsSince(from)).toEqual([`pull -q ${D_REF}`, 'pull postgres:16-alpine', `pull -q ${E_REF}`]);
    expect(stored().fleetDb).toMatchObject({ image: E_REF, previousImage: D_REF });
    fake.pullTo = { id: 'sha256:newer', digests: [F_REF] };
    fake.versions['sha256:newer'] = '16.7';
    fake.unready = ['sha256:newer'];
    from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true });
    expect(r.body).toMatchObject({ success: false, restarted: true, back: true });
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres', 'up -d --no-deps --force-recreate fleet-postgres']);
    expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:new', state: 'running' });
    expect(await dbPin.digestResolves(E_REF)).toBe(true);
    expect(services()['fleet-postgres'].image).toBe(E_REF);
  }, 30_000);

  it('a new digest that cannot be named is refused with nothing changed', async () => {
    fake.pullTo = newBuild();
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'pull' && args.includes(E_REF) ? { code: 1, out: '', err: 'Error response from daemon: toomanyrequests' } : undefined);
    const created = fake.containers[DB].created;
    const from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true });
    expect(r.body).toEqual({ success: false, error: `The new build ${short('e')} of postgres:16-alpine could not be given a name of its own on this machine (could not pull ${E_REF}: Error response from daemon: toomanyrequests), so a later move of the tag could leave the database on an image with no name; nothing was changed` });
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(fake.containers[DB].created).toBe(created);
    expect(stored().fleetDb.image).toBe(D_REF);
    expect(services()['fleet-postgres'].image).toBe(D_REF);
  }, 30_000);
});

describe('NM75 (c) a lost name is repaired before the tag is pulled', () => {
  it('U: the pull by digest comes before the tag pull, then the step moves the database', async () => {
    fake.registry[D_REF] = loseName();
    fake.pullTo = newBuild();
    const from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true });
    expect(r.body).toMatchObject({ success: true, restarted: true });
    const pulls = pullsSince(from);
    expect(pulls.indexOf(`pull -q ${D_REF}`)).toBeGreaterThanOrEqual(0);
    expect(pulls.indexOf(`pull -q ${D_REF}`)).toBeLessThan(pulls.indexOf('pull postgres:16-alpine'));
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
    expect(stored().fleetDb).toMatchObject({ image: E_REF, previousImage: D_REF });
  }, 30_000);

  it('the daily run: the run names it again first, then moves the database', async () => {
    fake.registry[D_REF] = loseName();
    fake.pullTo = newBuild();
    const from = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 0));
    const pulls = pullsSince(from);
    expect(pulls.indexOf(`pull -q ${D_REF}`)).toBeLessThan(pulls.indexOf('pull postgres:16-alpine'));
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    const file = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    expect(file.lastRun.results[0]).toMatchObject({ outcome: 'updated', text: `B1: ${DB} moved from PostgreSQL 16.4 (${short('d')}) to PostgreSQL 16.6 (${short('e')})` });
  }, 30_000);
});

describe('NM75 (d) the repair pull fails', () => {
  const refusal = `The image ${short('d')} the database container ${DB} runs has no name on this machine, and a pull by its digest failed (could not pull ${D_REF}: Error response from daemon: manifest for ${D_REF} not found: manifest unknown), so the manager could not start it again on that image if the new one failed; nothing was changed`;

  it('U: refused with the reason, no tag pull, nothing changed', async () => {
    loseName();
    fake.pullTo = newBuild();
    const created = fake.containers[DB].created;
    const from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true });
    expect(r).toEqual({ status: 409, body: { success: false, error: refusal } });
    expect(pullsSince(from)).toEqual([`pull -q ${D_REF}`]);
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(fake.containers[DB].created).toBe(created);
    expect(stored().fleetDb.image).toBe(D_REF);
    expect(services()['fleet-postgres'].image).toBe(D_REF);
  }, 30_000);

  it('the daily run: skipped with the reason before any pull of the tag, nothing changed', async () => {
    loseName();
    fake.pullTo = newBuild();
    const from = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 0));
    expect(pullsSince(from).filter(c => !c.startsWith('pull -q '))).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual([]);
    const file = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    const tail = `the image ${short('d')} of the database container ${DB} has no name on this machine, and a pull by its digest failed (could not pull ${D_REF}: Error response from daemon: manifest for ${D_REF} not found: manifest unknown), so postgres:16-alpine was not pulled: a recreate of that container could then need the registry`;
    expect(file.lastRun.results).toEqual([expect.objectContaining({ outcome: 'skipped', text: `B1: ${DB} skipped: ${tail}; it is tried at the next run` })]);
    expect(stored().fleetDb.image).toBe(D_REF);
  }, 30_000);
});

describe('NM75 (e) the repairs at manager start and at the daily run', () => {
  it('at start: one line per database it acted on, docker unanswered says can\'t confirm, nothing restarted', async () => {
    const old = loseName();
    fake.registry[D_REF] = old;
    let from = fake.calls.length;
    await startDbImageSchedule();
    stopDbImageSchedule();
    const db = lines.filter(l => l.startsWith('[Database]'));
    expect(db).toEqual([`[Database] Named the image ${short('d')} of the database container ${DB} (B1) again by a pull by its digest; it had no name on this machine, and nothing was restarted`]);
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(since(from).filter(c => c.startsWith('compose ') || c.startsWith('restart ') || c.startsWith('stop '))).toEqual([]);
    expect(await dbPin.digestResolves(D_REF)).toBe(true);

    legacyPin();
    lines.length = 0;
    from = fake.calls.length;
    await startDbImageSchedule();
    stopDbImageSchedule();
    expect(lines.filter(l => l.startsWith('[Database]'))).toEqual([]);
    expect(pullsSince(from)).toEqual([`pull -q ${D_REF}`]);
    fake.pullTo = newBuild();
    expect(await dbPin.pullTag('postgres:16-alpine')).toBeNull();
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
    fake.pullTo = null;

    loseName();
    delete fake.registry[D_REF];
    lines.length = 0;
    await startDbImageSchedule();
    stopDbImageSchedule();
    expect(lines.filter(l => l.startsWith('[Database]'))).toEqual([`[Database] The image ${short('d')} of the database container ${DB} (B1) has no name on this machine, and a pull by its digest failed (could not pull ${D_REF}: Error response from daemon: manifest for ${D_REF} not found: manifest unknown); a recreate of that container needs the registry until it is named; nothing was restarted`]);

    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect' ? { code: 1, out: '', err: 'Cannot connect to the Docker daemon' } : undefined);
    lines.length = 0;
    from = fake.calls.length;
    await startDbImageSchedule();
    stopDbImageSchedule();
    expect(lines.filter(l => l.startsWith('[Database]'))).toEqual([`[Database] Can't confirm whether the image ${short('d')} of the database container ${DB} (B1) has a name on this machine: docker did not answer whether ${short('d')} is on this machine; nothing was pulled or restarted`]);
  }, 30_000);

  it('at the daily run: the line comes before the run starts, and the repair restarts nothing', async () => {
    fake.registry[D_REF] = loseName();
    setRecord({ replication: { role: 'smdb_join', password: 'j', hostPort: 5433, publicHost: 'db.example.test', certHost: 'db.example.test' } });
    const from = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 0));
    const named = lines.indexOf(`[Database] Named the image ${short('d')} of the database container ${DB} (B1) again by a pull by its digest; it had no name on this machine, and nothing was restarted`);
    expect(named).toBeGreaterThanOrEqual(0);
    expect(named).toBeLessThan(lines.findIndex(l => l.startsWith('[DatabaseImages] The daily run started')));
    expect(composeCalls(from, 'up')).toEqual([]);
    const file = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    expect(file.lastRun.results[0].text).toBe(`B1: ${DB} waits one day, so the copies on other machines can take PostgreSQL 16.6 first; this manager cannot see whether they do`);
  }, 30_000);
});

describe('NM75 (h) a pin from before NM75, named only through its tag, is named before a tag pull', () => {
  const tooMany = 'Error response from daemon: toomanyrequests';

  it("U's question: the pull by digest comes before the tag pull, and the pin still resolves after it", async () => {
    legacyPin();
    fake.pullTo = newBuild();
    const from = fake.calls.length;
    const asked = await post({ which: 'main' });
    expect(asked.body).toMatchObject({ success: true, from: { image: D_REF, version: '16.4' }, to: { image: E_REF, version: '16.6' } });
    expect(pullsSince(from)).toEqual([`pull -q ${D_REF}`, 'pull postgres:16-alpine']);
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
  }, 30_000);

  it('U: the pull by digest fails while the pin still resolves: refused before the tag pull, nothing changed', async () => {
    legacyPin();
    fake.pullTo = newBuild();
    const refused: string[] = [];
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker' || args[0] !== 'pull' || !args.includes(D_REF)) return undefined;
      refused.push(args.join(' '));
      return { code: 1, out: '', err: tooMany };
    };
    const from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true });
    expect(r).toEqual({ status: 409, body: { success: false, error: `The image ${short('d')} the database container ${DB} runs could not be given a name of its own on this machine (could not pull ${D_REF}: ${tooMany}), and a pull of postgres:16-alpine could leave it without a name, so the manager could not start it again on that image if the new one failed; nothing was changed` } });
    expect(refused).toEqual([`pull -q ${D_REF}`]);
    expect(pullsSince(from)).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(stored().fleetDb.image).toBe(D_REF);
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
  }, 30_000);

  it('the daily run names it at its start, also when its database is stopped, and the pin resolves after the tag pull', async () => {
    legacyPin();
    fake.containers[DB].state = 'exited';
    fake.pullTo = newBuild();
    let namedAt = -1;
    fake.extra = (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'pull' && args.includes(D_REF) && namedAt < 0) namedAt = lines.length;
      return undefined;
    };
    const from = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 0));
    expect(namedAt).toBeGreaterThanOrEqual(0);
    expect(namedAt).toBeLessThanOrEqual(lines.findIndex(l => l.startsWith('[DatabaseImages] The daily run started')));
    expect(pullsSince(from)).toEqual([`pull -q ${D_REF}`, 'pull postgres:16-alpine']);
    expect(composeCalls(from, 'up')).toEqual([]);
    const file = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    expect(file.lastRun.results).toEqual([expect.objectContaining({ outcome: 'skipped', text: `B1: ${DB} skipped: its database container is stopped; it is tried at the next run` })]);
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
  }, 30_000);

  it('the daily run: the pull at its start fails, so the database is named again before the tag pull', async () => {
    legacyPin();
    fake.pullTo = newBuild();
    const refused: string[] = [];
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker' || args[0] !== 'pull' || !args.includes(D_REF) || refused.length > 0) return undefined;
      refused.push(args.join(' '));
      return { code: 1, out: '', err: tooMany };
    };
    const from = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 0));
    expect(lines).toContain(`[Database] A pull by the digest of the image ${short('d')} of the database container ${DB} (B1) failed (could not pull ${D_REF}: ${tooMany}), so the manager can't confirm that it has a name of its own on this machine, and a move of its tag can leave it without one; the manager tries again at its next start and before each pull that would move that tag; nothing was restarted`);
    expect(refused).toEqual([`pull -q ${D_REF}`]);
    expect(pullsSince(from)).toEqual([`pull -q ${D_REF}`, 'pull postgres:16-alpine', `pull -q ${E_REF}`]);
    const file = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    expect(file.lastRun.results[0]).toMatchObject({ outcome: 'updated' });
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
  }, 30_000);
});

describe('NM75 (i) two databases on different builds of one tag', () => {
  const tooMany = 'Error response from daemon: toomanyrequests';
  const B2_DB = 'b2-postgres';
  const G_REF = `postgres@sha256:${'9'.repeat(64)}`;

  /** b2's database runs an older build G with a name of its own; b1's runs D, the build the tag names, named only through it. */
  function secondBot(b2First = false): void {
    const reg = JSON.parse(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8'));
    const b1 = reg.instances.b1;
    const b2 = { ...b1, id: 'b2', sanitizedName: 'b2', displayName: 'B2', titleName: 'B2', updateToken: 'tok-b2-0123456789', fleetDb: { ...b1.fleetDb, containerName: B2_DB, volume: 'b2-data', image: G_REF } };
    reg.instances = b2First ? { b2, b1 } : { b1, b2 };
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify(reg));
    const g = { id: 'sha256:older', digests: [G_REF], named: [G_REF] };
    fake.images['sha256:older'] = g;
    fake.images[G_REF] = g;
    fake.versions['sha256:older'] = '16.2';
    fake.containers[B2_DB] = { project: 'b2', service: 'fleet-postgres', image: G_REF, imageId: 'sha256:older', state: 'running', created: ++fake.seq, def: '{}' };
    legacyPin();
    refusedD.length = 0;
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker' || args[0] !== 'pull' || !args.includes(D_REF)) return undefined;
      refusedD.push(args.join(' '));
      return { code: 1, out: '', err: tooMany };
    };
  }
  const refusedD: string[] = [];
  const otherRefusal = `The image ${short('d')} of the database container ${DB} could not be given a name of its own on this machine (could not pull ${D_REF}: ${tooMany}), and a pull of postgres:16-alpine could leave it without a name, so postgres:16-alpine was not pulled: a recreate of that container could then need the registry; nothing was changed`;

  it("U on b2's database names b1's build first; its pull fails, so the tag is not pulled and b1's build keeps resolving", async () => {
    secondBot();
    fake.pullTo = newBuild();
    const created = fake.containers[B2_DB].created;
    const from = fake.calls.length;
    const r = await post({ which: 'main', confirm: true }, 'b2');
    expect(r).toEqual({ status: 409, body: { success: false, error: otherRefusal } });
    expect(pullsSince(from)).toEqual([`pull -q ${G_REF}`]);
    expect(refusedD).toEqual([`pull -q ${D_REF}`]);
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(fake.containers[B2_DB].created).toBe(created);
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
    expect(await dbPin.digestResolves(G_REF)).toBe(true);
  }, 30_000);

  it("the daily run: b1's database is refused, and b2's after it is not allowed to pull the tag either", async () => {
    secondBot();
    fake.pullTo = newBuild();
    const from = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 0));
    expect(pullsSince(from).filter(c => !c.startsWith('pull -q '))).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
    const file = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    expect(file.lastRun.results.map((x: any) => [x.container, x.outcome])).toEqual([[DB, 'skipped'], [B2_DB, 'skipped']]);
    expect(file.lastRun.results[1].text).toMatch(new RegExp(`^B2: ${B2_DB} skipped: the image ${short('d').replace(/[$@]/g, '\\$&')} of the database container ${DB} could not be given a name of its own`));
  }, 30_000);

  it("the daily run, b2's database first: it names b1's build before the tag pull, the pull fails, so neither pulls the tag", async () => {
    secondBot(true);
    fake.pullTo = newBuild();
    const from = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 0));
    expect(pullsSince(from).filter(c => !c.startsWith('pull -q '))).toEqual([]);
    expect(refusedD).toEqual([`pull -q ${D_REF}`, `pull -q ${D_REF}`]);
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
    const file = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    expect(file.lastRun.results.map((x: any) => [x.container, x.outcome])).toEqual([[B2_DB, 'skipped'], [DB, 'skipped']]);
    expect(file.lastRun.results[0].text).toBe(`B2: ${B2_DB} skipped: ${otherRefusal.charAt(0).toLowerCase()}${otherRefusal.slice(1).replace(/; nothing was changed$/, '')}; it is tried at the next run`);
  }, 30_000);

  it('with every name made, U on b2 pulls both digests and then the tag, and b1 keeps a resolvable name', async () => {
    secondBot();
    fake.extra = null;
    fake.pullTo = newBuild();
    const from = fake.calls.length;
    const asked = await post({ which: 'main' }, 'b2');
    expect(asked.body).toMatchObject({ success: true, from: { image: G_REF, version: '16.2' }, to: { image: E_REF, version: '16.6' } });
    expect(pullsSince(from)).toEqual([`pull -q ${G_REF}`, `pull -q ${D_REF}`, 'pull postgres:16-alpine']);
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
  }, 30_000);

  const skippedFirst = (container: string) => `B2: ${container} skipped: ${otherRefusal.charAt(0).toLowerCase()}${otherRefusal.slice(1).replace(/; nothing was changed$/, '')}; it is tried at the next run`;

  it("the daily run, b2's database first and docker not answering for its container: b1's build is still named first, its pull fails, so the tag is not pulled", async () => {
    secondBot(true);
    const dPulls = fake.extra!;
    fake.extra = (cmd, args, stdin) => (cmd === 'docker' && args[0] === 'container' && args[1] === 'inspect' && args[args.length - 1] === B2_DB
      ? { code: 1, out: '', err: 'Error response from daemon: i/o timeout' } : dPulls(cmd, args, stdin));
    fake.pullTo = newBuild();
    const from = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 0));
    expect(pullsSince(from).filter(c => !c.startsWith('pull -q '))).toEqual([]);
    expect(refusedD).toEqual([`pull -q ${D_REF}`, `pull -q ${D_REF}`]);
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
    const file = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    expect(file.lastRun.results[0].text).toBe(skippedFirst(B2_DB));
  }, 30_000);

  it("the daily run, b2's database first with no container and no recorded digest: b1's build is still named first, so the tag is not pulled", async () => {
    secondBot(true);
    const reg = JSON.parse(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8'));
    delete reg.instances.b2.fleetDb.image;
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify(reg));
    delete fake.containers[B2_DB];
    fake.pullTo = newBuild();
    const from = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 0));
    expect(pullsSince(from).filter(c => !c.startsWith('pull -q '))).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual([]);
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
    const file = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    expect(file.lastRun.results[0].text).toBe(skippedFirst(B2_DB));
  }, 30_000);
});

describe('NM75 (j) a pull of a tag missing on this machine names nothing and refuses nothing', () => {
  const tooMany = 'Error response from daemon: toomanyrequests';
  /** The tag gone from the machine while b1's database still runs D, and every pull by digest of D refused. */
  const missingTag = () => {
    delete fake.images['postgres:16-alpine'];
    fake.pullTo = newBuild();
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'pull' && args.includes(D_REF) ? { code: 1, out: '', err: tooMany } : undefined);
  };

  it('a build of a new database whose tag is missing: the tag is pulled once, the database pinned to it and its digest named', async () => {
    reset();
    fake.containerd = true;
    fake.pullTo = newBuild();
    fake.versions['sha256:new'] = '16.6';
    // b0's database is pinned to a build this machine no longer holds and the registry refuses: a missing tag strips nothing, so it stops nothing.
    const G_REF = `postgres@sha256:${'9'.repeat(64)}`;
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'pull' && args.includes(G_REF) ? { code: 1, out: '', err: tooMany } : undefined);
    const b1 = {
      id: 'b1', sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB,
      envVars: { DATA_BACKEND: 'postgres' }, lastBuiltCommit: 'f'.repeat(40), updateToken: 'tok-b1-0123456789', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
      fleetDb: { ...FLEET_DB, password: 'pw' },
    };
    const b0 = { ...b1, id: 'b0', sanitizedName: 'b0', displayName: 'B0', titleName: 'B0', updateToken: 'tok-b0-0123456789', fleetDb: { ...b1.fleetDb, containerName: 'b0-postgres', volume: 'b0-data', image: G_REF } };
    fs.mkdirSync(path.join(h.dir, 'bots', 'b1', 'env'), { recursive: true });
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { b0, b1 } }));
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: COMPANION_URL });
    const from = fake.calls.length;
    expect((await containerManager.buildBot('b1')).success).toBe(true);
    expect((await containerManager.startBot('b1')).success).toBe(true);
    expect(pullsSince(from)).toEqual(['pull postgres:16-alpine', `pull -q ${E_REF}`]);
    expect(stored().fleetDb.image).toBe(E_REF);
    expect(services()['fleet-postgres'].image).toBe(E_REF);
    expect(composeCalls(from, 'up').length).toBeGreaterThan(0);
    expect(fake.containers[DB]).toMatchObject({ image: E_REF, state: 'running' });
    expect(lines.filter(l => l.includes('is not pinned') || l.includes('could not be given a name'))).toEqual([]);
    fake.pullTo = { id: 'sha256:newer', digests: [F_REF] };
    expect(await dbPin.pullTag('postgres:16-alpine')).toBeNull();
    expect(await dbPin.digestResolves(E_REF)).toBe(true);
  }, 30_000);

  it('the client image of a join, a switch or a move: the missing tag is pulled directly', async () => {
    const fleetJoin = await import('../../src/instance/fleetJoin');
    missingTag();
    const from = fake.calls.length;
    expect(await fleetJoin.ensureClientImage()).toBeNull();
    expect(pullsSince(from)).toEqual(['pull postgres:16-alpine']);
  }, 30_000);

  it("the database URL test's image: the missing tag is pulled directly and the database is tested", async () => {
    const { probeDatabaseUrl } = await import('../../src/webui/dbProbe');
    missingTag();
    const from = fake.calls.length;
    expect(await probeDatabaseUrl('postgresql://smdb:pw@db.invalid:5432/smdb', null)).toMatchObject({ ok: true });
    expect(pullsSince(from)).toEqual(['pull postgres:16-alpine']);
  }, 30_000);
});

describe('NM75 (f) the version read falls back to the image id', () => {
  it('a digest stripped by a tag move is read through the container\'s image id', async () => {
    containerdIds();
    legacyPin();
    fake.pullTo = newBuild();
    expect(await dbPin.pullTag('postgres:16-alpine')).toBeNull();
    expect(await dbPin.digestResolves(D_REF)).toBe(false);
    expect(await dbPin.serverVersion(D_REF)).toBeNull();
    expect(await dbPin.serverVersion(D_REF, DB)).toBe('16.4');
  }, 30_000);

  it('a container whose image id is another build is not read in its place', async () => {
    loseName();
    expect(await dbPin.serverVersion(D_REF, DB)).toBeNull();
  }, 30_000);
});

describe("NM75 (g) Contabo's case end to end", () => {
  it('a pinned main, the daily run pulls a newer build of its tag: the old build keeps its name, its version reads, and it moves', async () => {
    fake.pullTo = newBuild();
    const from = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 0));
    expect(pullsSince(from)).toEqual([`pull -q ${D_REF}`, 'pull postgres:16-alpine', `pull -q ${E_REF}`]);
    const file = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    expect(file.lastRun.results[0]).toMatchObject({ outcome: 'updated', text: `B1: ${DB} moved from PostgreSQL 16.4 (${short('d')}) to PostgreSQL 16.6 (${short('e')})` });
    expect(await dbPin.digestResolves(D_REF)).toBe(true);
    expect(await dbPin.digestResolves(E_REF)).toBe(true);
    fake.pullTo = { id: 'sha256:newer', digests: [F_REF] };
    expect(await dbPin.pullTag('postgres:16-alpine')).toBeNull();
    fake.offline = true;
    expect(await dbPin.digestResolves(E_REF)).toBe(true);
    expect(await dbPin.serverVersion(E_REF)).toBe('16.6');
    expect(await dbPin.serverVersion(D_REF)).toBe('16.4');
  }, 30_000);
});

describe('NM165 a tag pull while instances.json cannot be read', () => {
  it('no image can be named first, so the tag is not pulled, and the pull runs once the file reads', async () => {
    legacyPin();
    fake.pullTo = newBuild();
    breakRegistry();
    let from = fake.calls.length;
    const refused = await pullDatabaseTag('postgres:16-alpine');
    expect(refused).toEqual({ unlisted: reason() });
    expect(tagPullClause('postgres:16-alpine', refused!)).toBe(`did not pull postgres:16-alpine: ${reason()}`);
    expect(pullsSince(from)).toEqual([]);
    mendRegistry();
    from = fake.calls.length;
    expect(await pullDatabaseTag('postgres:16-alpine')).toBeNull();
    expect(pullsSince(from)).toEqual([`pull -q ${D_REF}`, 'pull postgres:16-alpine']);
  }, 30_000);

  it("U whose file stops reading after its own image was named: refused with the reason, the tag not pulled", async () => {
    fake.pullTo = newBuild();
    fake.extra = (cmd, args) => { if (cmd === 'docker' && args[0] === 'pull' && args.includes('-q')) breakRegistry(); return undefined; };
    const from = fake.calls.length;
    const r = await post({ which: 'main' });
    const why = reason();
    mendRegistry();
    expect(r.body).toEqual({ success: false, error: `postgres:16-alpine was not pulled, because the manager can't tell which databases on this machine run an image that the pull could leave without a name: ${why}; nothing was changed` });
    expect(pullsSince(from)).toEqual([`pull -q ${D_REF}`]);
  }, 30_000);
});
