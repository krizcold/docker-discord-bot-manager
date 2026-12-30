import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The route reads the repo at /repo: the fake fs maps it to h.repo, and the fake
// git/docker CLIs act on it. `git pull` writes h.pulled, when it is set, into the Authelia config,
// whose files are older than h.authelia, Authelia's state and start time; `docker compose build` exits h.buildExit;
// the helper container runs its script through sh with a fake docker on PATH
// whose `restart` exits h.restartCode.
const h = vi.hoisted(() => ({ repo: '', bin: '', pulled: '', buildExit: 0, authelia: '', autheliaErr: '', restartCode: 0, script: '', helperExit: -1, head: 'a'.repeat(40) }));

vi.mock('../../src/casaos/detector', () => ({ getDeploymentMode: async () => 'docker' }));
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const map = (p: any) => {
    const s = String(p).replace(/\\/g, '/');
    return h.repo && (s === '/repo' || s.startsWith('/repo/')) ? h.repo + s.slice(5) : p;
  };
  const existsSync = (p: any) => real.existsSync(map(p));
  const readFileSync = (p: any, ...rest: any[]) => (real.readFileSync as any)(map(p), ...rest);
  const statSync = (p: any, ...rest: any[]) => (real.statSync as any)(map(p), ...rest);
  return { ...real, default: { ...real, existsSync, readFileSync, statSync }, existsSync, readFileSync, statSync };
});
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const labels = {
    'com.docker.compose.project': 'dbm', 'com.docker.compose.service': 'manager',
    'com.docker.compose.project.working_dir': '/srv/dbm', 'com.docker.compose.project.config_files': '/srv/dbm/docker-compose.remote.yml',
  };
  const execSync = (cmd: string) => {
    if (cmd.startsWith('docker inspect')) return JSON.stringify([{ Config: { Labels: labels, Image: 'dbm-manager' } }]);
    if (cmd.startsWith('docker logs')) return 'helper output';
    if (cmd.includes('rev-parse HEAD')) return h.head;
    return '';
  };
  const spawn = (cmd: string, args: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    if (cmd === 'git' && args.includes('pull')) {
      if (h.pulled) real.execFileSync(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], process.argv[2])', path.join(h.repo, 'authelia', 'configuration.yml'), h.pulled]);
      h.head = 'b'.repeat(40);
    }
    setImmediate(() => child.emit('close', cmd === 'docker' ? h.buildExit : 0));
    return child;
  };
  const spawnSync = (cmd: string, args: string[]) => {
    const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
    if (cmd !== 'docker') throw new Error(`unexpected ${cmd}`);
    if (args[0] === 'compose' && args.includes('--services')) return ok('manager\ncaddy\nauthelia\n');
    if (args[0] === 'image') return ok('sha256:new');
    if (args[0] === 'inspect' && args[1] === 'dbm-self-update') {
      if (h.helperExit < 0) {
        const env = { ...process.env, PATH: h.bin + path.delimiter + process.env.PATH, RESTART_CODE: String(h.restartCode) };
        h.helperExit = real.spawnSync('sh', ['-c', h.script.replace(/^sleep 2; /, '')], { env, encoding: 'utf-8' }).status ?? 99;
      }
      return ok(`exited ${h.helperExit}`);
    }
    if (args[0] === 'inspect' && args[1] === 'authelia') return h.autheliaErr ? { status: 1, stdout: '', stderr: h.autheliaErr } : ok(h.authelia);
    if (args[0] === 'inspect') return ok('sha256:new');
    if (args[0] === 'compose' && args.includes('--images')) return ok('dbm-manager\n');
    if (args[0] === 'compose' && args.includes('json')) return ok(JSON.stringify({ services: { manager: { build: { context: '.' } } } }));
    if (args[0] === 'run' && args[1] === '--rm') return ok('whole\n');
    if (args[0] === 'run') { h.script = args[args.length - 1]; return ok('id'); }
    return ok('');
  };
  const execFile = (cmd: string, args: string[], opts: any, cb: (e: unknown, r?: unknown, r2?: unknown) => void) => {
    if (cmd === 'docker') {
      const viaExec = (args[0] === 'inspect' && args.length === 2) || args[0] === 'logs';
      const r = viaExec ? { status: 0, stdout: String(execSync(`docker ${args.join(' ')}`)), stderr: '' } : spawnSync(cmd, args);
      queueMicrotask(() => cb(r.status === 0 ? null : Object.assign(new Error(r.stderr), { stderr: r.stderr }), r.stdout, r.stderr));
      return;
    }
    if (cmd === 'git') {
      const stdout = args.includes('rev-parse') ? h.head : args.includes('rev-list') ? '0' : '';
      queueMicrotask(() => cb(null, { stdout, stderr: '' }));
      return;
    }
    return (real.execFile as any)(cmd, args, opts, cb);
  };
  return { ...real, execSync, execFile, spawn, spawnSync };
});

import * as selfUpdate from '../../src/manager/selfUpdate';

const root = path.join(__dirname, '../..');
const LATER = '2026-02-01T00:00:01Z';
let tmp: string;
const touch = (f: string, at: string) => fs.utimesSync(path.join(h.repo, 'authelia', f), new Date(at), new Date(at));

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'b24-2-'));
  h.repo = path.join(tmp, 'repo').replace(/\\/g, '/');
  fs.mkdirSync(path.join(h.repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(h.repo, 'authelia'));
  fs.writeFileSync(path.join(h.repo, 'authelia', 'configuration.yml'), 'a: 1\n');
  fs.writeFileSync(path.join(h.repo, 'authelia', 'users_database.yml'), 'users: {}\n');
  for (const f of ['configuration.yml', 'users_database.yml']) touch(f, '2026-01-01T00:00:00Z');
  h.authelia = 'true 2026-02-01T00:00:00.123456789Z';
  h.autheliaErr = '';
  h.buildExit = 0;
  h.bin = path.join(tmp, 'bin');
  fs.mkdirSync(h.bin);
  fs.writeFileSync(path.join(h.bin, 'docker'), '#!/bin/sh\ncase "$*" in *restart*) exit "$RESTART_CODE";; esac\nexit 0\n');
  fs.chmodSync(path.join(h.bin, 'docker'), 0o755);
  h.pulled = '';
  h.restartCode = 0;
  h.script = '';
  h.helperExit = -1;
  h.head = 'a'.repeat(40);
});

afterEach(() => {
  vi.useRealTimers();
  h.repo = '';
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Line = [string, string | undefined];
async function update(): Promise<{ lines: Line[]; err: Error | null }> {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const lines: Line[] = [];
  let err: Error | null = null;
  const done = selfUpdate.runManagerUpdate((m, l) => { lines.push([m, l]); }).catch((e) => { err = e; });
  for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(10000);
  await done;
  return { lines, err };
}

const warned = (lines: Line[]) => lines.some(([m, l]) => l === 'warning' && m.includes('restart authelia'));

describe('a manager update that changes Authelia config restarts Authelia', () => {
  for (const f of ['configuration.yml', 'users_database.yml']) {
    it(`NM159 a ${f} that changed after Authelia started, with nothing new to pull, restarts Authelia`, async () => {
      touch(f, LATER);
      const { lines, err } = await update();
      expect(err).toBeNull();
      expect(h.script).toContain('restart authelia');
      expect(lines.some(([m, l]) => l === 'warning' && m.startsWith('[Update] Authelia started before its settings files last changed, so the recreate also restarts Authelia; that logs everyone out.'))).toBe(true);
    });
  }

  it('NM159 the run after one whose build failed restarts Authelia for the files that run pulled', async () => {
    h.pulled = 'a: 2\n';
    h.buildExit = 1;
    expect((await update()).err?.message).toContain('docker exited with code 1');
    expect(h.script).toBe('');
    h.pulled = '';
    h.buildExit = 0;
    expect((await update()).err).toBeNull();
    expect(h.script).toContain('restart authelia');
  });

  it('NM159 a start time that docker does not give restarts Authelia and says so', async () => {
    h.autheliaErr = 'error during connect: context deadline exceeded';
    const { lines } = await update();
    expect(h.script).toContain('restart authelia');
    expect(lines.some(([m]) => m.startsWith('[Update] Docker did not say when Authelia started, so the recreate also restarts Authelia'))).toBe(true);
  });

  for (const [what, stage] of [
    ['is stopped', () => { h.authelia = 'false 2026-02-01T00:00:00Z'; }],
    ['has no container', () => { h.autheliaErr = 'Error: No such object: authelia'; }],
  ] as const) {
    it(`NM159 an Authelia that ${what} is not restarted, since the recreate starts it with the present files`, async () => {
      touch('configuration.yml', LATER);
      stage();
      const { err } = await update();
      expect(err).toBeNull();
      expect(h.script).toContain('up -d --remove-orphans');
      expect(h.script).not.toContain('restart');
    });
  }

  it('a pull that changes the Authelia config restarts Authelia after the recreate and warns', async () => {
    h.pulled = 'a: 2\n';
    const { lines, err } = await update();
    expect(err).toBeNull();
    expect(h.script).toMatch(/up -d --remove-orphans && \{ docker compose -p 'dbm' -f 'docker-compose.remote.yml' restart authelia \|\| exit 3; \}$/);
    expect(warned(lines)).toBe(true);
    expect(lines.at(-1)).toEqual(['[Update] Applied without a manager restart.', 'success']);
  });

  it('a pull that leaves the Authelia config alone neither restarts it nor warns', async () => {
    const { lines, err } = await update();
    expect(err).toBeNull();
    expect(h.script).toContain('up -d --remove-orphans');
    expect(h.script).not.toContain('restart');
    expect(warned(lines)).toBe(false);
  });

  it('a failed Authelia restart is reported as that, with the restart command, not as a failed recreate', async () => {
    h.pulled = 'a: 2\n';
    h.restartCode = 1;
    const { err } = await update();
    expect(h.helperExit).toBe(3);
    expect(err).not.toBeNull();
    const msg = (err as unknown as Error).message;
    expect(msg).toContain('restarting Authelia failed');
    expect(msg).toContain('docker compose -f docker-compose.remote.yml restart authelia');
    expect(msg).not.toContain('did not take effect');
    expect(msg).not.toContain('up -d manager');
  });

  it('the README says when Authelia is restarted', () => {
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    expect(readme).not.toContain('so the auth layer is patched too');
    expect(readme).toMatch(/restart[s]? Authelia/i);
    const ps = fs.readFileSync(path.join(root, 'update.ps1'), 'utf8');
    expect(ps).toMatch(/restart authelia/);
  });
});

// update.sh needs bash and a POSIX PATH: Linux only.
describe.skipIf(process.platform === 'win32')('update.sh', () => {
  // child_process is mocked above; update.sh needs the real one.
  const run = async (changeConfig: boolean): Promise<string[]> => {
    const { spawnSync: realSpawnSync } = await vi.importActual<typeof import('child_process')>('child_process');
    const repo = path.join(tmp, 'clone');
    fs.mkdirSync(path.join(repo, 'authelia'), { recursive: true });
    for (const f of ['update.sh', 'image-check.sh']) fs.copyFileSync(path.join(root, f), path.join(repo, f));
    fs.writeFileSync(path.join(repo, 'docker-compose.remote.yml'), 'services: {}\n');
    fs.writeFileSync(path.join(repo, '.env'), 'AUTHELIA_HOST=x\n');
    fs.writeFileSync(path.join(repo, 'authelia', 'configuration.yml'), 'a: 1\n');
    fs.writeFileSync(path.join(repo, 'authelia', 'users_database.yml'), 'users: {}\n');
    for (const f of ['configuration.yml', 'users_database.yml']) fs.utimesSync(path.join(repo, 'authelia', f), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    const log = path.join(tmp, 'sh-calls');
    fs.writeFileSync(log, '');
    fs.writeFileSync(path.join(h.bin, 'docker'), `#!/bin/sh\necho "docker $*" >> '${log}'\ncase "$*" in *--images*) echo manager-image;; *' config') printf 'services:\\n  discordbotmanagerapp:\\n    build:\\n      context: .\\n';; 'run --rm '*) echo whole;; *--services*) printf 'manager\\nauthelia\\n';; *StartedAt*authelia) echo 2026-02-01T00:00:00.123456789Z;; esac\nexit 0\n`);
    fs.writeFileSync(path.join(h.bin, 'git'), `#!/bin/sh\ncase "$*" in *pull*) ${changeConfig ? "echo 'a: 2' > authelia/configuration.yml" : ':'};; *rev-parse*) echo abc;; esac\nexit 0\n`);
    fs.chmodSync(path.join(h.bin, 'git'), 0o755);
    const r = realSpawnSync('bash', [path.join(repo, 'update.sh')], { cwd: repo, env: { ...process.env, PATH: h.bin + ':' + process.env.PATH }, encoding: 'utf-8' });
    expect(r.status, r.stderr).toBe(0);
    return fs.readFileSync(log, 'utf8').split('\n');
  };

  it('restarts Authelia only when the pull changed its config', async () => {
    expect((await run(true)).some((l) => /compose .*restart authelia/.test(l))).toBe(true);
    fs.rmSync(path.join(tmp, 'clone'), { recursive: true, force: true });
    expect((await run(false)).some((l) => /restart authelia/.test(l))).toBe(false);
  });
});
