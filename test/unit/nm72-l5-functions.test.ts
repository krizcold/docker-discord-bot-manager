import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The wait for a database server on a clock the test moves, and the functions of dbImagePin.ts that change a compose
// or write a line, called directly, with the removal of named services of dockerClient.ts and of casaos/api.ts. A docker
// call that gets no answer takes its whole time limit; a docker that is spawned does only what the test makes it do.
const h = vi.hoisted(() => ({ now: 0, limits: [] as number[], pauses: [] as number[], answers: false, spawned: [] as string[][], kills: [] as string[], child: null as any, env: undefined as NodeJS.ProcessEnv | undefined, buildx: true }));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = await import('events');
  const spawn = (_cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (signal: string) => { h.kills.push(signal); return true; };
    h.spawned.push(args);
    h.env = opts?.env;
    h.child = child;
    return child;
  };
  const execFile = (_cmd: string, _args: string[], opts: { timeout: number }, cb: (err: Error | null, out: string, stderr: string) => void) => {
    h.limits.push(opts.timeout);
    if (!h.answers) h.now += opts.timeout;
    queueMicrotask(() => (h.answers ? cb(null, '', '') : cb(new Error('no response'), '', 'no response')));
  };
  const execSync = () => {
    if (!h.buildx) throw new Error('no buildx');
    return '';
  };
  const mod = { ...real, execFile, execSync, spawn };
  return { ...mod, default: mod };
});

import * as casaosApi from '../../src/casaos/api';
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

describe('NM86 a compose run of docker mode', () => {
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    Object.assign(h, { spawned: [], child: null, env: undefined, buildx: true });
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    ['is set for an up that builds where buildx is there', { build: true }, true, '1'],
    ['stays as it was for an up that builds without buildx', { build: true }, false, '0'],
    ['stays as it was for an up that does not build', {}, true, '0'],
  ])('DOCKER_BUILDKIT %s', async (_case, opts, buildx, value) => {
    vi.stubEnv('DOCKER_BUILDKIT', '0');
    h.buildx = buildx;
    const run = dockerClient.composeUp('/x/compose.yml', 'b1', undefined, opts);
    h.child.emit('close', 0);
    await run;
    expect(h.env?.DOCKER_BUILDKIT).toBe(value);
  });

  it.each<[string, () => Promise<void>, string]>([
    ['up', () => dockerClient.composeUp('/x/compose.yml', 'b1'), 'up -d --remove-orphans'],
    ['pull', () => dockerClient.composePull('/x/compose.yml', 'b1', ['app'], true), 'pull --policy missing app'],
  ])('the log names the command when it starts and when it is completed: %s', async (what, start, command) => {
    const run = start();
    h.child.emit('close', 0);
    await run;
    expect(log.mock.calls).toEqual([
      [`[Docker] Running: docker compose -f /x/compose.yml -p b1 ${command}`],
      [`[Docker] Compose ${what} completed: b1`],
    ]);
  });

  it.each([
    ['the exit code alone when docker printed nothing', '', 'Docker compose up failed with exit code 1'],
    ['all five lines docker printed', 'l1\nl2\nl3\nl4\nl5\n', 'Docker compose up failed with exit code 1:\nl1\nl2\nl3\nl4\nl5'],
    ['the last five of six lines', 'l1\nl2\nl3\nl4\nl5\nl6\n', 'Docker compose up failed with exit code 1:\nl2\nl3\nl4\nl5\nl6'],
  ])('the error of a failed up holds %s', async (_case, printed, message) => {
    const run = dockerClient.composeUp('/x/compose.yml', 'b1').then(() => 'done', (e: Error) => e.message);
    if (printed) h.child.stderr.emit('data', Buffer.from(printed));
    h.child.emit('close', 1);
    expect(await run).toBe(message);
  });

  it("a pull runs with the manager's environment", async () => {
    vi.stubEnv('DOCKER_HOST', 'tcp://docker.test:2375');
    const run = dockerClient.composePull('/x/compose.yml', 'b1', ['app'], false);
    h.child.emit('close', 0);
    await run;
    expect(h.env?.DOCKER_HOST).toBe('tcp://docker.test:2375');
  });
});

describe('NM113 the removal of named services of a CasaOS app', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(h, { spawned: [], kills: [], child: null });
  });
  afterEach(() => { vi.useRealTimers(); });

  /** The answer stays 'none' until the removal gives one, so a removal that never answers fails an assertion. */
  const start = (services = ['app']) => {
    const got = { answer: 'none' as unknown, log: [] as string[] };
    void casaosApi.composeRemoveServices('b1', '/x/compose.yml', services, l => { got.log.push(l); }).then(r => { got.answer = r; });
    return got;
  };
  const passes = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const prints = (stream: 'stdout' | 'stderr', text: string) => { h.child[stream].emit('data', Buffer.from(text)); };

  it('with no service named, docker is not started, since it would remove every service of the app', async () => {
    const got = start([]);
    await passes(0);
    expect(got.answer).toEqual({ success: true });
    expect(h.spawned).toEqual([]);
  });

  it('a removal that worked is a success, every line docker printed is logged, and nothing is stopped later', async () => {
    const got = start();
    expect(h.spawned).toEqual([['compose', '-p', 'b1', '-f', '/x/compose.yml', 'rm', '-s', '-f', 'app']]);
    prints('stdout', 'Container b1-app-1 Stopped');
    prints('stderr', 'Container b1-app-1 Removed');
    h.child.emit('close', 0);
    await passes(0);
    expect(got).toEqual({ answer: { success: true }, log: ['Container b1-app-1 Stopped', 'Container b1-app-1 Removed'] });
    await passes(120_000);
    expect(h.kills).toEqual([]);
  });

  it("a failed removal is answered with the exit code and docker's last five lines", async () => {
    const got = start();
    prints('stdout', 'l1\nl2\n');
    prints('stderr', 'l3\nl4\nl5\nl6\n');
    h.child.emit('close', 1);
    await passes(0);
    expect(got.answer).toEqual({ success: false, error: 'docker compose rm failed (exit code 1):\nl2\nl3\nl4\nl5\nl6' });
  });

  it('a failed removal that printed nothing is answered with the exit code alone', async () => {
    const got = start();
    h.child.emit('close', 17);
    await passes(0);
    expect(got.answer).toEqual({ success: false, error: 'docker compose rm failed (exit code 17)' });
  });

  it('a removal that does not end is stopped after two minutes and answered as timed out', async () => {
    const got = start();
    await passes(119_999);
    expect({ answer: got.answer, kills: h.kills }).toEqual({ answer: 'none', kills: [] });
    await passes(1);
    expect({ answer: got.answer, kills: h.kills }).toEqual({ answer: { success: false, error: 'Compose rm timed out after 120s' }, kills: ['SIGTERM'] });
  });

  it('after an error is answered, nothing more is logged and nothing is stopped', async () => {
    const got = start();
    prints('stdout', 'half a line');
    h.child.emit('error', new Error('kill EPERM'));
    h.child.emit('close', 1);
    await passes(120_000);
    expect(got).toEqual({ answer: { success: false, error: 'Failed to start compose rm: kill EPERM' }, log: [] });
    expect(h.kills).toEqual([]);
  });
});
