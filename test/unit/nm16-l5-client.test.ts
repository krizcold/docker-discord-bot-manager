import { afterEach, describe, expect, it, vi } from 'vitest';

const d = vi.hoisted(() => ({ argv: [] as string[][], out: '', fail: null as string | null }));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const answer = (args: string[]): string => {
    d.argv.push(args);
    if (d.fail) throw Object.assign(new Error(d.fail), { stderr: d.fail });
    return d.out;
  };
  const execFileSync = (_f: string, args: string[]) => answer(args);
  const execFile = (_f: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    try { done(null, { stdout: answer(args), stderr: '' }); } catch (e) { done(e); }
  };
  const mod = { ...real, execFile, execFileSync };
  return { ...mod, default: mod };
});

import { composeImages, containerRestarts, containerRun, imagesByLabel, listBotContainers, listBotContainersAsync, readLogTail, verifyComposeProjectRunning } from '../../src/docker/dockerClient';

const FORMAT = '{{.ID}}|{{.Names}}|{{.State}}|{{.Status}}|{{.Label "com.docker.compose.project"}}|{{.Label "bot-id"}}|{{.Label "com.docker.compose.service"}}';
const ARGV = ['ps', '-a', '--filter', 'label=managed-by=discord-bot-manager', '--format', FORMAT];
const OUT = 'abc123|b1-app|running|Up 2 minutes|b1|b1|app\ndef456|b1-fleet-postgres|exited|Exited (0) 1 hour ago|b1||fleet-postgres\n';
const PARSED = [
  { id: 'abc123', name: 'b1-app', state: 'running', status: 'Up 2 minutes', ports: [], project: 'b1', botId: 'b1', service: 'app' },
  { id: 'def456', name: 'b1-fleet-postgres', state: 'exited', status: 'Exited (0) 1 hour ago', ports: [], project: 'b1', service: 'fleet-postgres' },
];

afterEach(() => { d.argv = []; d.out = ''; d.fail = null; vi.restoreAllMocks(); });

describe.each([
  ['listBotContainers', listBotContainers],
  ['listBotContainersAsync', listBotContainersAsync],
])('NM16 L5: %s', (_name, list) => {
  it('L1 runs docker ps over every managed container and parses each field', async () => {
    d.out = OUT;
    expect(await list()).toEqual(PARSED);
    expect(d.argv).toEqual([ARGV]);
  });
  it('L2 a container with no compose labels has no project or bot id', async () => {
    d.out = 'abc123|lone|running|Up 1 second|||';
    expect(await list()).toEqual([{ id: 'abc123', name: 'lone', state: 'running', status: 'Up 1 second', ports: [] }]);
  });
  it('L3 an unanswered listing is null and logged', async () => {
    d.fail = 'Cannot connect to the Docker daemon';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await list()).toBeNull();
    expect(err.mock.calls[0][0]).toBe('[Docker] Failed to list containers:');
  });
});

describe('NM86: the images of a label', () => {
  it('are asked for as repository:tag and answered once each, without blank lines and unnamed images', async () => {
    d.out = 'b1-b1:A\r\n\r\n<none>:<none>\nb1-b1:<none>\n b1-b1-worker:A \nb1-b1:A\n';
    expect(await imagesByLabel('dbm.bot', 'b1')).toEqual(['b1-b1:A', 'b1-b1-worker:A']);
    expect(d.argv).toEqual([['images', '--filter', 'label=dbm.bot=b1', '--format', '{{.Repository}}:{{.Tag}}']]);
  });

  it('an unanswered listing is null and logged with the label and the reason docker gave', async () => {
    d.fail = 'Cannot connect to the Docker daemon';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await imagesByLabel('dbm.bot', 'b1')).toBeNull();
    expect(err.mock.calls).toEqual([['[Docker] Failed to list the images labelled dbm.bot=b1: Cannot connect to the Docker daemon']]);
  });
});

describe('NM86: what docker says about the restarts of a container', () => {
  it.each([
    ['a count of two digits is read whole', 'false true 12 2026-12-31T10:00:00.5Z', { ok: true, restarting: false, count: 12 }],
    ['a container between two restarts is not gone', 'true false 1 2026-12-31T10:00:00.5Z', { ok: true, restarting: true, count: 1 }],
    ['an answer with text before it is an error that quotes it', 'note: false true 0 2026-12-31T10:00:00.5Z', { error: "docker's answer could not be read: note: false true 0 2026-12-31T10:00:00.5Z" }],
    ['an answer with text after it is an error that quotes it', 'false true 0 2026-12-31T10:00:00.5Z x', { error: "docker's answer could not be read: false true 0 2026-12-31T10:00:00.5Z x" }],
  ])('%s', async (_name, out, answer) => {
    d.out = out;
    expect(await containerRestarts('c1')).toEqual(answer);
  });

  it('NM246: one look gives the state, the count and the last start, also of a container that has ended', async () => {
    d.out = 'false false 2 2026-12-31T09:59:58.123456789Z\n';
    expect(await containerRun('c1')).toEqual({ ok: true, restarting: false, running: false, count: 2, startedAt: '2026-12-31T09:59:58.123456789Z' });
    expect(d.argv).toEqual([['container', 'inspect', '-f', '{{.State.Restarting}} {{.State.Running}} {{.RestartCount}} {{.State.StartedAt}}', 'c1']]);
    expect(await containerRestarts('c1')).toEqual({ gone: true });
  });

  it('a failure without a reason reads as no answer from docker', async () => {
    d.fail = '\n';
    expect(await containerRestarts('c1')).toEqual({ error: 'docker did not answer' });
  });
});

describe('NM86: the error of a log read', () => {
  it.each([
    ['names what was thrown when it is no error', undefined, 'undefined'],
    ['keeps the words of the prefix later in the reason', new Error('the reader said: Docker command failed: x'), 'the reader said: Docker command failed: x'],
    ['loses the prefix and nothing of the reason when no space parts them', new Error('Docker command failed:x y'), 'x y'],
  ])('%s', async (_name, thrown, error) => {
    expect(await readLogTail('c1', 1, () => Promise.reject(thrown))).toEqual({ error });
  });
});

describe('NM86: the images of a compose project', () => {
  it('are read from the resolved config as JSON, without a service that is empty or has no image', async () => {
    d.out = JSON.stringify({ services: { app: { image: 'redis:8' }, empty: null, built: {} } });
    expect(await composeImages('/x/compose.yml', 'b1')).toEqual({ app: 'redis:8' });
    expect(d.argv).toEqual([['compose', '-f', '/x/compose.yml', '-p', 'b1', 'config', '--format', 'json']]);
  });
});

describe('NM86: a service that may complete', () => {
  it('is a problem when its status only mentions an exit with 0', async () => {
    d.out = 'b1-schema-1|dead|Dead after Exited (0)|schema';
    expect(await verifyComposeProjectRunning('b1', 0, 0, ['schema'])).toEqual({ allRunning: false, problems: ['b1-schema-1: dead (Dead after Exited (0))'] });
  });
});
