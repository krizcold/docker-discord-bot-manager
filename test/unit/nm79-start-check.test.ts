import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ results: [] as Array<true | Error>, calls: 0 }));

vi.mock('child_process', () => {
  const execSync = (cmd: string) => {
    if (cmd !== 'docker info') return '';
    const r = h.results[h.calls++];
    if (r === undefined || r === true) return '';
    throw r;
  };
  const mod = { execSync, execFile: () => {}, execFileSync: () => '', spawn: () => {} };
  return { ...mod, default: mod };
});

import { checkDockerAtStart, dockerFailReason } from '../../src/docker/startCheck';

function errWith(props: Record<string, unknown>): Error {
  return Object.assign(new Error(String(props.message ?? 'failed')), props);
}

describe('the start retries the Docker check', () => {
  let warn: { mock: { calls: unknown[][] } };
  let log: { mock: { calls: unknown[][] } };
  let error: { mock: { calls: unknown[][] } };
  const sleep = vi.fn(async () => {});
  const exit = vi.fn();

  beforeEach(() => {
    h.results = []; h.calls = 0; sleep.mockClear(); exit.mockClear();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  const retryLines = () => warn.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[Init] Docker did not answer'));
  const logLines = () => log.mock.calls.map(c => String(c[0]));

  it('a first try that succeeds makes one call and no retry line', async () => {
    h.results = [true];
    const ok = await checkDockerAtStart({ sleep, exit });
    expect(ok).toBe(true);
    expect(h.calls).toBe(1);
    expect(retryLines()).toEqual([]);
    expect(logLines()).toContain('[Init] Docker connection OK');
    expect(sleep).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('two failures then success make three calls and two short retry lines', async () => {
    h.results = [errWith({ code: 'ETIMEDOUT', message: 'spawnSync /bin/sh ETIMEDOUT' }),
      errWith({ status: 1, stderr: Buffer.from('Cannot connect to the Docker daemon at unix:///var/run/docker.sock.\nmore\n') }),
      true];
    const ok = await checkDockerAtStart({ sleep, exit, waitMs: 7 });
    expect(ok).toBe(true);
    expect(h.calls).toBe(3);
    expect(retryLines()).toEqual([
      '[Init] Docker did not answer (try 1 of 6): ETIMEDOUT',
      '[Init] Docker did not answer (try 2 of 6): Cannot connect to the Docker daemon at unix:///var/run/docker.sock.',
    ]);
    expect(logLines()).toContain('[Init] Docker connection OK after 3 tries');
    expect(logLines()).not.toContain('[Init] Docker connection OK');
    expect(sleep.mock.calls).toEqual([[7], [7]]);
    expect(exit).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('six failures make six calls and then give up with exit code 1', async () => {
    h.results = Array.from({ length: 10 }, () => errWith({ code: 'ENOENT' }));
    const ok = await checkDockerAtStart({ sleep, exit });
    expect(ok).toBe(false);
    expect(h.calls).toBe(6);
    expect(retryLines()).toHaveLength(6);
    expect(retryLines()[5]).toBe('[Init] Docker did not answer (try 6 of 6): ENOENT');
    expect(sleep).toHaveBeenCalledTimes(5);
    expect(sleep).toHaveBeenCalledWith(5000);
    expect(error.mock.calls.map(c => String(c[0]))).toEqual([
      '[Init] ERROR: Cannot connect to Docker daemon!',
      '[Init] Mount the Docker socket: -v /var/run/docker.sock:/var/run/docker.sock',
      '[Init] (Docker Desktop exposes the daemon at that path on Windows too).',
    ]);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('the reason stays short for an error object with a circular reference', () => {
    const e: any = new Error('spawnSync /bin/sh ETIMEDOUT\n    at stack line');
    e.self = e; e.spawnargs = ['-c', 'docker info']; e.code = 'ETIMEDOUT';
    expect(dockerFailReason(e)).toBe('ETIMEDOUT');
    const noCode: any = new Error('first line\nsecond line');
    noCode.loop = { back: noCode };
    expect(dockerFailReason(noCode)).toBe('first line');
    expect(dockerFailReason(errWith({ message: 'x'.repeat(500) })).length).toBeLessThanOrEqual(203);
  });
});
