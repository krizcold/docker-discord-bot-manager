import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The b16-1-update harness: the repo at /repo maps to h.repo, git and docker are fakes. h.steps lists each build, each
// read of the built image's name, each check of the image and the launch of the recreate helper. The Nth check answers h.answers[N], the Nth build exits
// with h.builds[N].
const h = vi.hoisted(() => {
  const nodeOs = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const data = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'nm234-update-'));
  process.env.DATA_DIR = data;
  return {
    data, repo: '', head: 'a'.repeat(40), steps: [] as string[], checks: [] as string[][], timeouts: [] as unknown[],
    image: 'dbm-manager', config: '', names: [] as { args: string[]; cwd?: string }[], named: { status: 0, stdout: 'dbm-manager\n', stderr: '' },
    answers: [] as { status: number; stdout: string; stderr: string }[], builds: [] as number[],
    lines: [] as string[], announced: [] as boolean[],
  };
});

vi.mock('../../src/casaos/detector', () => ({ getDeploymentMode: async () => 'docker' }));
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const map = (p: any) => {
    const s = String(p).replace(/\\/g, '/');
    return h.repo && (s === '/repo' || s.startsWith('/repo/')) ? h.repo + s.slice(5) : p;
  };
  const existsSync = (p: any) => real.existsSync(map(p));
  const readFileSync = (p: any, ...rest: any[]) => (real.readFileSync as any)(map(p), ...rest);
  return { ...real, default: { ...real, existsSync, readFileSync }, existsSync, readFileSync };
});
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const labels = {
    'com.docker.compose.project': 'dbm', 'com.docker.compose.service': 'manager',
    'com.docker.compose.project.working_dir': '/srv/dbm', 'com.docker.compose.project.config_files': '/srv/dbm/docker-compose.remote.yml',
  };
  const spawn = (cmd: string, args: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    if (cmd === 'git' && args.includes('pull')) h.head = 'b'.repeat(40);
    let code = 0;
    if (cmd === 'docker') {
      h.announced.push(h.lines.includes('[Update] Rebuilding the stack images...'));
      h.steps.push(args.slice(args.indexOf('build')).join(' '));
      code = h.builds.shift() ?? 0;
    }
    setImmediate(() => child.emit('close', code));
    return child;
  };
  const docker = (args: string[], opts: any) => {
    const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
    if (args[0] === 'inspect' && args.length === 2) return ok(JSON.stringify([{ Config: { Labels: labels, Image: h.image } }]));
    if (args[0] === 'run' && args[1] === '--rm') {
      h.steps.push('check');
      h.checks.push(args);
      h.timeouts.push(opts?.timeout);
      return h.answers.shift() ?? { status: 1, stdout: '', stderr: 'no answer staged' };
    }
    if (args[0] === 'run') { h.steps.push('recreate'); return ok('id'); }
    if (args[0] === 'compose' && args.includes('json')) return ok(h.config);
    if (args[0] === 'compose' && args.includes('--images')) { h.steps.push('name'); h.names.push({ args, cwd: opts?.cwd }); return h.named; }
    if (args[0] === 'compose' && args.includes('--services')) return ok('manager\n');
    if (args[0] === 'inspect' && args[1] === 'dbm-self-update') return ok('exited 0');
    if (args[0] === 'image' || args[0] === 'inspect') return ok('sha256:new');
    return ok('');
  };
  const execFile = (cmd: string, args: string[], opts: any, cb: (e: unknown, r?: unknown, r2?: unknown) => void) => {
    if (cmd === 'docker') {
      const r = docker(args, opts);
      const message = `Command failed: docker ${args.join(' ')}\n${r.stderr}`;
      queueMicrotask(() => cb(r.status === 0 ? null : Object.assign(new Error(message), { stderr: r.stderr }), r.stdout, r.stderr));
      return;
    }
    if (cmd === 'git') {
      const stdout = args.includes('rev-parse') ? h.head : args.includes('rev-list') ? '0' : '';
      queueMicrotask(() => cb(null, { stdout, stderr: '' }));
      return;
    }
    return (real.execFile as any)(cmd, args, opts, cb);
  };
  const heldSpawn = (await import('./dump-fake')).withDumpHolder(spawn as any);
  return { ...real, execFile, spawn: heldSpawn };
});

import * as imageCheck from '../../src/manager/imageCheck';
import * as selfUpdate from '../../src/manager/selfUpdate';

const WHOLE = { status: 0, stdout: 'whole\n', stderr: '' };
const DAMAGED = { status: 1, stdout: 'damaged\n', stderr: 'Command failed' };
const DOWN = { status: 1, stdout: '', stderr: 'docker: Cannot connect to the Docker daemon.' };
const COMMIT = `--build-arg BUILD_COMMIT=${'b'.repeat(40)}`;
const BUILD = [`build ${COMMIT}`, 'name'];
const AGAIN = `build --no-cache ${COMMIT}`;

const REBUILDING = '[Update] Rebuilding the stack images...';
const NO_ANSWER = '[Update] The check of the image just built gave no usable answer.';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nm234-repo-'));
  h.repo = path.join(tmp, 'repo').replace(/\\/g, '/');
  fs.mkdirSync(path.join(h.repo, '.git'), { recursive: true });
  h.head = 'a'.repeat(40);
  h.steps = [];
  h.checks = [];
  h.timeouts = [];
  h.builds = [];
  h.lines = [];
  h.announced = [];
  h.image = 'dbm-manager';
  h.config = JSON.stringify({ services: { manager: { build: { context: '.' } } } });
  h.names = [];
  h.named = { status: 0, stdout: 'dbm-manager\n', stderr: '' };
});
afterEach(() => {
  vi.useRealTimers();
  h.repo = '';
  fs.rmSync(tmp, { recursive: true, force: true });
});
afterAll(() => { fs.rmSync(h.data, { recursive: true, force: true }); });

async function update(answers: typeof h.answers) {
  h.answers = [...answers];
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const lines: string[] = [];
  h.lines = lines;
  let err: Error | null = null;
  const done = selfUpdate.runManagerUpdate((m) => { lines.push(m); }).then(() => {}, (e) => { err = e; });
  for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(10000);
  await done;
  return { lines, message: (err as Error | null)?.message ?? null };
}

async function stopped(r: Awaited<ReturnType<typeof update>>, message: string, steps: string[]): Promise<void> {
  expect(h.steps).toEqual(steps);
  expect(r.message).toBe(message);
  expect(r.lines.filter((l) => l === REBUILDING)).toHaveLength(steps.length ? 1 : 0);
  expect(h.announced).toEqual(steps.filter((s) => s.startsWith('build')).map(() => true));
  expect(r.lines.filter((l) => l === `[Update] ${imageCheck.IMAGE_DAMAGED}`)).toHaveLength(steps.includes(AGAIN) ? 1 : 0);
  expect(await selfUpdate.readLastUpdate()).toMatchObject({ state: 'failed', message: r.message });
}

describe('NM234 the self-update checks the image it built before it recreates anything', () => {
  it('a whole image: one build, one check, then the recreate, and no word of the check', async () => {
    const r = await update([WHOLE]);
    expect(r.message).toBeNull();
    expect(h.steps).toEqual([...BUILD, 'check', 'recreate']);
    expect(h.checks).toEqual([['run', '--rm', '--network', 'none', '--entrypoint', 'sh', 'dbm-manager', '-c', imageCheck.IMAGE_CHECK]]);
    expect(h.timeouts[0]).toBeGreaterThan(0);
    expect(r.lines.filter((l) => l === REBUILDING)).toHaveLength(1);
    expect(h.announced).toEqual([true]);
    expect(r.lines.join('\n')).not.toMatch(/cache|damaged|whole/);
  });

  it('a damaged image is built once more without the cache, checked again and started', async () => {
    const r = await update([DAMAGED, WHOLE]);
    expect(r.message).toBeNull();
    expect(h.steps).toEqual([...BUILD, 'check', AGAIN, 'check', 'recreate']);
    expect(r.lines.filter((l) => l === REBUILDING)).toHaveLength(1);
    expect(h.announced).toEqual([true, true]);
    expect(r.lines.filter((l) => l === `[Update] ${imageCheck.IMAGE_DAMAGED}`)).toHaveLength(1);
  });

  it('two damaged images end the update before the recreate', async () => {
    const r = await update([DAMAGED, DAMAGED, WHOLE]);
    await stopped(r, `${imageCheck.IMAGE_STILL_DAMAGED} ${imageCheck.IMAGE_KEPT}`, [...BUILD, 'check', AGAIN, 'check']);
  });

  it('a build without the cache that fails ends the update, and is not told as done', async () => {
    h.builds = [0, 1];
    const r = await update([DAMAGED, WHOLE]);
    await stopped(r, `${imageCheck.IMAGE_REBUILD_FAILED} (docker exited with code 1) ${imageCheck.IMAGE_KEPT}`, [...BUILD, 'check', AGAIN]);
    expect(r.message).not.toContain(imageCheck.IMAGE_STILL_DAMAGED);
  });

  it.each([
    ['docker does not answer', DOWN],
    ['the check ends with an error after it said whole', { ...WHOLE, status: 1 }],
    ['the check says nothing', { status: 0, stdout: '', stderr: '' }],
    ['the check is cut off and says nothing', { status: 1, stdout: '', stderr: '' }],
  ])('no verdict (%s) ends the update and does not call the image damaged', async (_what, answer) => {
    const r = await update([answer, WHOLE]);
    await stopped(r, `${imageCheck.IMAGE_UNCHECKED} ${imageCheck.IMAGE_KEPT}`, [...BUILD, 'check']);
    expect(`${r.message}${r.lines.join('\n')}`).not.toContain('holds empty');
    expect(r.lines.join('\n')).not.toMatch(/Command failed|echo damaged/);
    expect(r.lines.filter((l) => l === NO_ANSWER || l === DOWN.stderr)).toEqual([answer === DOWN ? DOWN.stderr : NO_ANSWER]);
  });

  it('a manager that runs a pinned image: the image the compose file names now is checked', async () => {
    h.image = 'ghcr.io/example/manager:1.2.3';
    const r = await update([DAMAGED, WHOLE]);
    expect(r.message).toBeNull();
    expect(h.names).toEqual([{ args: ['compose', '-p', 'dbm', '-f', 'docker-compose.remote.yml', 'config', '--images', 'manager'], cwd: '/repo' }]);
    expect(h.checks).toEqual([imageCheck.imageCheckArgs('dbm-manager'), imageCheck.imageCheckArgs('dbm-manager')]);
  });

  it.each([
    ['compose fails', { status: 1, stdout: '', stderr: 'no configuration file provided' }, 'no configuration file provided'],
    ['compose fails after it printed a name', { status: 1, stdout: 'dbm-manager\n', stderr: 'broken' }, 'broken'],
    ['compose prints nothing', { status: 0, stdout: '\n', stderr: '' }, 'docker compose gave none'],
  ])('a built image whose name cannot be read (%s) ends the update, and no other image is checked', async (_what, named, reason) => {
    h.named = named;
    const r = await update([WHOLE]);
    await stopped(r, `${imageCheck.IMAGE_UNCHECKED} ${imageCheck.IMAGE_KEPT}`, BUILD);
    expect(r.lines).toContain(`[Update] The name of the image just built could not be read: ${reason}`);
  });

  it.each([
    ['replaces build: by image:', { services: { manager: { image: 'ghcr.io/example/manager:1.2.3' }, caddy: { build: { context: '.' } } } }, 'The manager service in docker-compose.remote.yml runs a pulled image (ghcr.io/example/manager:1.2.3) with no build section, so a self-update cannot rebuild it.'],
    ['takes the service out', { services: { caddy: { build: { context: '.' } } } }, 'docker-compose.remote.yml has no manager service, so a self-update cannot rebuild it.'],
  ])('a pull that %s ends the update: no build, no check, no recreate, and the sentence of the check before an update', async (_what, config, sentence) => {
    h.config = JSON.stringify(config);
    const r = await update([WHOLE]);
    await stopped(r, `The stack was not rebuilt or recreated: ${sentence}`, []);
    expect(r.lines).toEqual(['[Update] Fetching latest code...']);
    expect(await selfUpdate.updateBlocker()).toBe(sentence);
  });

  it('a config that is not JSON after the pull ends the update like a failed read, with the values of .env hidden', async () => {
    fs.writeFileSync(path.join(h.repo, '.env'), 'MY_KEY=hunter2zq\n');
    h.config = 'hunter2zq';
    const r = await update([WHOLE]);
    expect(r.message).toMatch(/^The stack was not rebuilt or recreated: could not read the compose file docker-compose\.remote\.yml: .*\*\*\*.*JSON/);
    expect(r.message).not.toContain('hunter2zq');
    await stopped(r, r.message as string, []);
    expect(r.lines).toEqual(['[Update] Fetching latest code...']);
  });

  it.each([
    ['docker does not answer', DOWN, DOWN.stderr],
    ['the check says nothing', { status: 0, stdout: '', stderr: '' }, NO_ANSWER],
  ])('a second check with no verdict (%s) ends the update too', async (_what, answer, reason) => {
    const r = await update([DAMAGED, answer]);
    await stopped(r, `${imageCheck.IMAGE_UNCHECKED} ${imageCheck.IMAGE_KEPT}`, [...BUILD, 'check', AGAIN, 'check']);
    expect(r.message).not.toContain(imageCheck.IMAGE_STILL_DAMAGED);
    const told = r.lines.filter((l) => [`[Update] ${imageCheck.IMAGE_DAMAGED}`, DOWN.stderr, NO_ANSWER].includes(l));
    expect(told).toEqual([`[Update] ${imageCheck.IMAGE_DAMAGED}`, reason]);
  });
});
