import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The wait for a database server on a clock the test moves, and the functions of dbImagePin.ts that change a compose
// or write a line, called directly, with dockerClient.ts's removal of named services. A docker call that gets no answer
// takes its whole time limit.
const h = vi.hoisted(() => ({ now: 0, limits: [] as number[], pauses: [] as number[], answers: false }));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const execFile = (_cmd: string, _args: string[], opts: { timeout: number }, cb: (err: Error | null, out: string, stderr: string) => void) => {
    h.limits.push(opts.timeout);
    if (!h.answers) h.now += opts.timeout;
    queueMicrotask(() => (h.answers ? cb(null, '', '') : cb(new Error('no response'), '', 'no response')));
  };
  const mod = { ...real, execFile };
  return { ...mod, default: mod };
});

import * as dockerClient from '../../src/docker/dockerClient';
import * as dbPin from '../../src/instance/dbImagePin';

describe('NM109 the wait for a database server', () => {
  beforeEach(() => {
    Object.assign(h, { now: 1_000_000, limits: [], pauses: [], answers: false });
    vi.spyOn(Date, 'now').mockImplementation(() => h.now);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => {
      h.pauses.push(ms);
      h.now += ms;
      queueMicrotask(fn);
      return 0;
    }) as unknown as typeof setTimeout);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  const ready = (timing: { readyMs: number; pauseMs: number; tryMs?: number }) => dbPin.engineReady('b1-db', 'postgres', {}, timing);

  it('a server that never answers is tried again after a pause, the last try ends at the deadline, and no pause follows it', async () => {
    const answer = await ready({ readyMs: 100, pauseMs: 30, tryMs: 40 });
    expect({ answer, limits: h.limits, pauses: h.pauses }).toEqual({ answer: false, limits: [40, 30], pauses: [30] });
  });

  it('no pause is started when it would end at the deadline', async () => {
    const answer = await ready({ readyMs: 100, pauseMs: 30, tryMs: 70 });
    expect({ answer, limits: h.limits, pauses: h.pauses }).toEqual({ answer: false, limits: [70], pauses: [] });
  });

  it('a server is not asked once the time is up, and counts as not ready', async () => {
    h.answers = true;
    const answer = await ready({ readyMs: 0, pauseMs: 30 });
    expect({ answer, limits: h.limits }).toEqual({ answer: false, limits: [] });
  });
});

describe('NM109 the line of a database left on its tag', () => {
  it('a digest docker could not read is named with the container, the error and the tag', () => {
    expect(dbPin.unpinnedLine('b1-db', 'postgres:16-alpine', 'no answer'))
      .toBe('[Database] The registry digest for b1-db could not be read (no answer), so its database container is written with postgres:16-alpine and is not pinned');
  });
});

describe('NM109 the rename of a compose service', () => {
  it.each<[string, any]>([
    ['an empty file', null],
    ['no services', {}],
    ['no service of the old name', { services: { app: { depends_on: ['a'] } } }],
    ['the new name taken', { services: { a: { image: '1' }, b: { image: '2' }, app: { depends_on: ['a'] } } }],
  ])('a compose with nothing to rename stays as it is: %s', (_case, compose) => {
    const before = structuredClone(compose);
    dbPin.renameService(compose, 'a', 'b');
    expect(compose).toEqual(before);
  });

  it('a dependency list names the new key and keeps its other entries', () => {
    const compose = { services: { app: { depends_on: ['cache', 'a'] }, cache: {}, a: { image: 'i' } } };
    dbPin.renameService(compose, 'a', 'b');
    expect(compose.services).toEqual({ app: { depends_on: ['cache', 'b'] }, cache: {}, b: { image: 'i' } });
  });

  it('a dependency map names the new key and keeps each condition with its service', () => {
    const compose = { services: { app: { depends_on: { cache: { condition: 'service_healthy' }, a: { condition: 'service_started' } } }, cache: {}, a: { image: 'i' } } };
    dbPin.renameService(compose, 'a', 'b');
    expect(compose.services).toEqual({ app: { depends_on: { cache: { condition: 'service_healthy' }, b: { condition: 'service_started' } } }, cache: {}, b: { image: 'i' } });
  });

  it.each<[string, any]>([
    ['an empty body', null],
    ['an empty depends_on', { depends_on: null }],
    ['a depends_on that is text', { depends_on: 'a' }],
  ])('another service does not stop the rename and stays as it is: %s', (_case, other) => {
    const compose: any = { services: { a: { image: 'i' }, other: structuredClone(other) } };
    dbPin.renameService(compose, 'a', 'b');
    expect(compose.services).toEqual({ b: { image: 'i' }, other });
  });
});

describe('NM109 the definition version label', () => {
  it('the stored version is read from a label map and from a label list, and is unknown without the label', () => {
    expect(dbPin.definitionLabel({ labels: { 'dbm.definition-version': '0' } })).toBe(0);
    expect(dbPin.definitionLabel({ labels: ['dbm.definition-version=2'] })).toBe(2);
    expect(dbPin.definitionLabel({ labels: {} })).toBeUndefined();
  });

  it('a new version replaces the old one in a label list and the other labels stay', () => {
    const svc = { labels: ['managed-by=discord-bot-manager', 'dbm.definition-version=0', 'service-type=database'] };
    dbPin.setDefinitionLabel(svc, 1);
    expect(svc.labels).toEqual(['managed-by=discord-bot-manager', 'service-type=database', 'dbm.definition-version=1']);
  });

  it('labels that are text are replaced by the version label alone', () => {
    const svc = { labels: 'x' };
    dbPin.setDefinitionLabel(svc, 1);
    expect(svc.labels).toEqual({ 'dbm.definition-version': '1' });
  });
});

describe('NM111 the removal of named services of a compose project', () => {
  beforeEach(() => { Object.assign(h, { limits: [], answers: false }); });

  it('with no service named, docker is not asked, since it would remove every service of the project', async () => {
    await expect(dockerClient.composeRemoveServices('/x/compose.yml', 'b1', [])).resolves.toBeUndefined();
    expect(h.limits).toEqual([]);
  });

  it('docker has three minutes to stop and remove the named services', async () => {
    await expect(dockerClient.composeRemoveServices('/x/compose.yml', 'b1', ['app'])).rejects.toThrow('no response');
    expect(h.limits).toEqual([180_000]);
  });
});
