import { beforeEach, describe, expect, it, vi } from 'vitest';

// The reads of dbImagePin.ts called directly: what counts as a database service of a compose, how an image reference
// is taken apart, and what a docker answer becomes. Only execFile is replaced, so its options and both error texts show.
const h = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: string[]; opts: any }>,
  answer: { err: null as Error | null, out: '', stderr: '' },
}));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const execFile = (cmd: string, args: string[], opts: any, cb: (err: Error | null, out: string, stderr: string) => void) => {
    h.calls.push({ cmd, args, opts });
    setImmediate(() => cb(h.answer.err, h.answer.out, h.answer.stderr));
  };
  const mod = { ...real, execFile };
  return { ...mod, default: mod };
});

import * as dbPin from '../../src/instance/dbImagePin';

const TAG = 'postgres:16-alpine';
const D = `postgres@sha256:${'d'.repeat(64)}`;
const OURS = { 'managed-by': 'discord-bot-manager', 'service-type': 'database' };
const OURS_LIST = ['managed-by=discord-bot-manager', 'service-type=database'];
const MONGO = { image: 'mongo:7', container_name: 'b1-mongo', labels: OURS };
const FOUND = { key: 'mongo', containerName: 'b1-mongo', owner: null, image: 'mongo:7' };

beforeEach(() => {
  h.calls.length = 0;
  h.answer = { err: null, out: '', stderr: '' };
});

describe('NM109 the database services of a compose', () => {
  it('an engine outside the table is named by its repository', () => {
    expect(dbPin.engineName('redis')).toBe('redis');
  });

  it('no service has no definition version', () => {
    expect(dbPin.definitionLabel(undefined)).toBeUndefined();
  });

  it('a database whose labels are written as a list is found', () => {
    expect(dbPin.companionServices({ services: { mongo: { ...MONGO, labels: OURS_LIST } } }, {})).toEqual([FOUND]);
  });

  it('a label list entry that is not text is passed over', () => {
    expect(dbPin.companionServices({ services: { mongo: { ...MONGO, labels: [5, ...OURS_LIST] } } }, {})).toEqual([FOUND]);
  });

  it('an empty labels line in another service does not hide the database', () => {
    expect(dbPin.companionServices({ services: { app: { image: 'b1-app', labels: null }, mongo: MONGO } }, {})).toEqual([FOUND]);
  });

  it.each([
    ['an empty file', null],
    ['no services key', {}],
    ['an empty services key', { services: null }],
  ])('a compose with no services has no database: %s', (_name, compose) => {
    expect(dbPin.companionServices(compose, {})).toEqual([]);
  });

  it('a service with an empty body does not hide the database', () => {
    expect(dbPin.companionServices({ services: { broken: null, mongo: MONGO } }, {})).toEqual([FOUND]);
  });

  it.each([
    ['no container_name', { image: 'mongo:7', labels: OURS }],
    ['a container_name that is a number', { image: 'mongo:7', labels: OURS, container_name: 5 }],
  ])('a labelled database is named by its service key with %s', (_name, svc) => {
    expect(dbPin.companionServices({ services: { mongo: svc } }, {})).toStrictEqual([{ ...FOUND, containerName: 'mongo' }]);
  });

  it('the container of the copy record belongs to that record', () => {
    const compose = { services: { copy: { image: D, container_name: 'b1-fleet-postgres-replica' } } };
    expect(dbPin.companionServices(compose, { fleetDb: null, fleetDbReplica: { containerName: 'b1-fleet-postgres-replica' } }))
      .toEqual([{ key: 'copy', containerName: 'b1-fleet-postgres-replica', owner: 'fleetDbReplica', image: D }]);
  });

  it("a repo's own service labelled as a database is not the manager's", () => {
    expect(dbPin.companionServices({ services: { mongo: { ...MONGO, labels: { 'service-type': 'database' } } } }, {})).toEqual([]);
  });

  it.each([
    ['a number as its image', { container_name: 'b1-mongo', labels: OURS, image: 16 }],
    ['no image', { container_name: 'b1-mongo', labels: OURS }],
  ])('a database with %s in the file has empty text as its image',(_name, svc) => {
    expect(dbPin.companionServices({ services: { mongo: svc } }, {})).toStrictEqual([{ ...FOUND, image: '' }]);
  });
});

describe('NM109 image references', () => {
  it.each([
    ['mirror.example/docker.io/postgres:16', 'mirror.example/docker.io/postgres'],
    ['mirror.example/library/postgres:16', 'mirror.example/library/postgres'],
  ])('a repository of another registry keeps its whole path: %s', (ref, repository) => {
    expect(dbPin.imageRepository(ref)).toBe(repository);
  });

  it("Docker Hub's full name of postgres is the repository postgres", () => {
    expect(dbPin.imageRepository('docker.io/library/postgres:16-alpine')).toBe('postgres');
  });

  it('a digest with a 65th digit is not a digest reference', () => {
    expect(dbPin.isDigestRef(D)).toBe(true);
    expect(dbPin.isDigestRef(`${D}0`)).toBe(false);
  });
});

describe('NM109 the answers of docker', () => {
  it.each([
    ['a read', () => dbPin.imageDigest(TAG, 'postgres'), 15_000],
    ['a pull', () => dbPin.pullTag(TAG), 600_000],
    ['a version', () => dbPin.serverVersion(TAG), 60_000],
  ])('%s has its time limit', async (_name, call, timeout) => {
    await call();
    expect(h.calls.map(c => c.opts.timeout)).toEqual([timeout]);
  });

  it("a failed pull gives docker's last line, though its text ends with a line break", async () => {
    h.answer = { err: new Error('x'), out: '', stderr: 'Pulling from library/postgres\nError response from daemon: no space left on device\n' };
    expect(await dbPin.pullTag(TAG)).toBe('could not pull postgres:16-alpine: Error response from daemon: no space left on device');
  });

  it("a failed read gives docker's own words, not the command line node names", async () => {
    h.answer = { err: new Error('Command failed: docker image inspect'), out: '', stderr: 'Cannot connect to the Docker daemon' };
    expect(await dbPin.imageDigest(TAG, 'postgres')).toEqual({ error: 'Cannot connect to the Docker daemon' });
  });

  it('an empty answer means the image has no digest', async () => {
    h.answer.out = '\n';
    expect(await dbPin.imageDigest(TAG, 'postgres')).toEqual({ digest: null });
  });

  it('the digests are asked of docker in the form the code reads', async () => {
    h.answer.out = JSON.stringify([D]);
    expect(await dbPin.imageDigest(TAG, 'postgres')).toEqual({ digest: D });
    expect(h.calls.map(c => [c.cmd, ...c.args])).toEqual([['docker', 'image', 'inspect', '-f', '{{json .RepoDigests}}', TAG]]);
  });

  it('an answer that is not JSON is an error that quotes its first 80 letters', async () => {
    h.answer.out = 'x'.repeat(100);
    expect(await dbPin.imageDigest(TAG, 'postgres')).toEqual({ error: `docker answered ${'x'.repeat(80)} for the digests of postgres:16-alpine` });
  });

  it('a digest entry that is not text is passed over', async () => {
    h.answer.out = JSON.stringify([5, D]);
    expect(await dbPin.imageDigest(TAG, 'postgres')).toEqual({ digest: D });
  });

  it.each([
    ['no digest', 'postgres'],
    ['a short digest', 'postgres@sha256:short'],
    ['text before sha256', `postgres@xsha256:${'e'.repeat(64)}`],
    ['a 65th digit', `postgres@sha256:${'e'.repeat(65)}`],
  ])('a malformed entry is passed over for the next one: %s', async (_name, bad) => {
    h.answer.out = JSON.stringify([bad, D]);
    expect(await dbPin.imageDigest(TAG, 'postgres')).toEqual({ digest: D });
  });
});
