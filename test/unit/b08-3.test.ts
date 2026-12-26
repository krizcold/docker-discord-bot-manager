import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A fake git and docker: h.oldHead/h.newHead are HEAD before and after the pull,
// h.stack lists the running containers (service, config hash, image id, image ref,
// running), h.want the declared config hashes, and h.helper the helper's status.
const h = vi.hoisted(() => ({
  repo: '', head: '', newHead: '', fetchFails: false, calls: [] as string[][],
  want: '' as string, stack: [] as string[], imageIds: {} as Record<string, string>,
  helper: '' as string, helperExit: 0, build: true as boolean, hashArgs: [] as string[], runningImage: '', helperErr: '', helperLog: null as null | ((args: string[]) => string),
  authelia: 'true 2026-02-01T00:00:00.5Z', hashOf: null as null | ((value: (name: string) => string) => string), hashEnv: null as NodeJS.ProcessEnv | null,
  helperLogFails: false, configText: '', dotenvBase: null as string | null, spawned: [] as string[][],
  // What compose answers for a file that requires BOT_DOMAIN_BASE: its environment goes before .env, also when empty.
  refusal: (args: string[], opts: any): string => {
    if (h.dotenvBase === null || args[0] !== 'compose') return '';
    const env = opts?.env ?? process.env;
    const value = env.BOT_DOMAIN_BASE === undefined ? h.dotenvBase : env.BOT_DOMAIN_BASE;
    return value ? '' : 'required variable BOT_DOMAIN_BASE is missing a value: set BOT_DOMAIN_BASE in .env';
  },
}));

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
  const real2 = await vi.importActual<typeof import('fs')>('fs');
  const labels = {
    'com.docker.compose.project': 'dbm', 'com.docker.compose.service': 'manager',
    'com.docker.compose.project.working_dir': '/srv/dbm', 'com.docker.compose.project.config_files': '/srv/dbm/docker-compose.remote.yml',
  };
  const execSync = (cmd: string) => {
    if (cmd.startsWith('docker inspect')) return JSON.stringify([{ Config: { Labels: labels, Image: 'dbm-manager' } }]);
    if (cmd.startsWith('docker logs')) return 'Container dbm-caddy Recreate';
    if (cmd.includes('rev-parse HEAD')) return h.head;
    return '';
  };
  const execFile = (cmd: string, args: string[], opts: unknown, cb: (e: unknown, r?: unknown, r2?: unknown) => void) => {
    if (cmd === 'docker') {
      const viaExec = (args[0] === 'inspect' && args.length === 2) || args[0] === 'logs';
      const refused = h.refusal(args, opts);
      const r = refused ? { status: 1, stdout: '', stderr: refused } : args[0] === 'logs' && h.helperLogFails ? { status: 1, stdout: '', stderr: 'error during connect: context deadline exceeded' }
        : args[0] === 'logs' && h.helperLog ?{ status: 0, stdout: h.helperLog(args), stderr: '' }
        : viaExec ? { status: 0, stdout: String(execSync(`docker ${args.join(' ')}`)), stderr: '' } : spawnSync(cmd, args, opts as any);
      queueMicrotask(() => cb(r.status === 0 ? null : Object.assign(new Error(r.stderr), { stderr: r.stderr }), r.stdout, r.stderr));
      return;
    }
    if (args.includes('fetch') && h.fetchFails) {
      const err: any = new Error('Command failed: git fetch');
      err.stderr = 'fatal: unable to access the remote: Could not resolve host\n';
      setImmediate(() => cb(err));
      return;
    }
    let stdout = '';
    if (args.includes('--abbrev-ref')) stdout = 'main';
    else if (args.includes('rev-parse')) stdout = h.head;
    else if (args.includes('rev-list')) stdout = '0';
    setImmediate(() => cb(null, { stdout, stderr: '' }));
  };
  const spawn = (cmd: string, args: string[], opts: unknown) => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    h.spawned.push([cmd, ...args]);
    if (cmd === 'git' && args.includes('pull')) h.head = h.newHead;
    setImmediate(() => child.emit('close', cmd === 'docker' && h.refusal(args, opts) ? 1 : 0));
    return child;
  };
  // As compose does: its environment goes before .env, whose quotes it takes off.
  const composeValue = (env: NodeJS.ProcessEnv) => (name: string): string => {
    if (env[name] !== undefined) return env[name] as string;
    let dotenv = '';
    try { dotenv = real2.readFileSync(`${h.repo}/.env`, 'utf8'); } catch { /* none */ }
    return new RegExp(`^(?:export )?${name}=(.*)$`, 'm').exec(dotenv)?.[1].replace(/^(["'])(.*)\1$/, '$2') ?? '';
  };
  const spawnSync = (cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
    h.calls.push([cmd, ...args]);
    const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
    const no = { status: 1, stdout: '', stderr: 'No such object' };
    if (cmd !== 'docker') throw new Error(`unexpected ${cmd}`);
    if (args[0] === 'compose' && args.includes('--services')) return ok(h.want.replace(/ \S+/g, ''));
    // Compose hashes binds as resolved; only the host's project dir reproduces
    // the hashes the running containers carry.
    if (args[0] === 'compose' && args.includes('--hash')) {
      const at = (f: string) => args[args.indexOf(f) + 1];
      const hostHash = at('--project-directory') === '/srv/dbm' && at('-f') === '/repo/docker-compose.remote.yml';
      h.hashArgs = args;
      if (h.hashOf) return ok(`manager ${h.hashOf(composeValue(opts?.env ?? process.env))}\n`);
      return ok(hostHash ? h.want : h.want.replace(/ h/g, ' in-container-'));
    }
    if (args[0] === 'compose' && args.includes('json')) {
      if (h.configText) return ok(h.configText);
      // compose config prints each $ of a value as $$.
      const environment = { HOST_DATA_DIR: composeValue(opts?.env ?? process.env)('HOST_DATA_DIR').replace(/\$/g, () => '$$') };
      return ok(JSON.stringify({ services: { manager: { environment, ...(h.build ? { build: { context: '.' }, image: 'dbm-manager' } : { image: 'ghcr.io/x/dbm:latest' }) } } }));
    }
    if (args[0] === 'compose' && args.includes('ps')) return ok(h.stack.map((_, i) => `c${i}`).join('\n'));
    if (args[0] === 'container' && args[1] === 'inspect') {
      if (h.helperErr) return { status: 1, stdout: '', stderr: h.helperErr };
      if (!h.helper) return no;
      return ok(args.some((a) => a.includes('ExitCode')) ? `${h.helper} ${h.helperExit}` : h.helper);
    }
    if (args[0] === 'image') return ok(h.imageIds[args[2]] || 'sha256:none');
    if (args[0] === 'inspect' && args[1] === 'dbm-self-update') return ok(`${h.helper || 'exited'} ${h.helperExit}`);
    if (args[0] === 'inspect' && /^c\d+$/.test(args[1])) return ok(h.stack[Number(args[1].slice(1))]);
    if (args[0] === 'inspect' && args[1] === 'authelia') return ok(h.authelia);
    if (args[0] === 'inspect') return ok(h.runningImage || h.imageIds['dbm-manager']);
    if (args[0] === 'run') return ok('id');
    return ok('');
  };
  return { ...real, execSync, execFile, spawn, spawnSync };
});

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
let tmp: string;

async function load() {
  vi.resetModules();
  return import('../../src/manager/selfUpdate');
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'b08-3-'));
  h.repo = path.join(tmp, 'repo').replace(/\\/g, '/');
  fs.mkdirSync(path.join(h.repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(h.repo, 'authelia'));
  fs.copyFileSync(path.join(__dirname, '../../docker-compose.remote.yml'), path.join(h.repo, 'docker-compose.remote.yml'));
  process.env.DATA_DIR = path.join(tmp, 'data');
  process.env.MANAGER_BUILD_COMMIT = A;
  h.head = A;
  h.newHead = A;
  h.fetchFails = false;
  h.calls = [];
  h.want = 'manager h1\ncaddy h2\n';
  h.stack = ['manager h1 sha256:m dbm-manager true', 'caddy h2 sha256:c caddy:2 true'];
  h.imageIds = { 'dbm-manager': 'sha256:m', 'caddy:2': 'sha256:c' };
  h.helper = '';
  h.helperExit = 0;
  h.build = true;
  h.hashArgs = [];
  h.runningImage = '';
  h.helperErr = '';
  h.helperLog = null;
  h.helperLogFails = false;
  h.configText = '';
  h.authelia = 'true 2026-02-01T00:00:00.5Z';
  h.hashOf = null;
  h.dotenvBase = null;
  h.spawned = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  h.repo = '';
  delete process.env.DATA_DIR;
  delete process.env.MANAGER_BUILD_COMMIT;
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Line = [string, string | undefined];
async function update(mod: Awaited<ReturnType<typeof load>>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  const lines: Line[] = [];
  let err: Error | null = null;
  let outcome: unknown = null;
  const done = mod.runManagerUpdate((m, l) => { lines.push([m, l]); }).then((o) => { outcome = o; }, (e) => { err = e; });
  for (let i = 0; i < 12; i++) await vi.advanceTimersByTimeAsync(10000);
  await done;
  return { lines, err: err as Error | null, outcome: outcome as { state: string; message: string } | null };
}

const launched = () => h.calls.some((c) => c[1] === 'run');

describe('the version answer says what it could check', () => {
  it('a failed git fetch answers checked:false with the reason', async () => {
    h.fetchFails = true;
    const v = await (await load()).getManagerVersion();
    expect(v.checked).toBe(false);
    expect(v.fetchError).toContain('Could not resolve host');
  });

  it('a fetch that works answers checked:true', async () => {
    const v = await (await load()).getManagerVersion();
    expect(v.checked).toBe(true);
    expect(v.stamped).toBe(true);
    expect(v.updateInProgress).toBe(false);
  });

  it('a stack service on an older config reads as an update to apply', async () => {
    h.stack[1] = 'caddy h-old sha256:c caddy:2 true';
    const v = await (await load()).getManagerVersion();
    expect(v.stackPending).toBe(true);
    expect(v.updateAvailable).toBe(true);
  });

  it('an unstamped build says so', async () => {
    process.env.MANAGER_BUILD_COMMIT = '';
    const v = await (await load()).getManagerVersion();
    expect(v.stamped).toBe(false);
  });

  it('a manager service with no build section answers supported:false', async () => {
    h.build = false;
    const mod = await load();
    expect(await mod.updateBlocker()).toContain('pulled image (dbm-manager)');
    const v = await mod.getManagerVersion();
    expect(v.supported).toBe(false);
  });
});

describe('nothing to apply is decided from the whole stack', () => {
  it('an unchanged HEAD with an older Caddy config still recreates the stack', async () => {
    h.stack[1] = 'caddy h-old sha256:c caddy:2 true';
    const { lines } = await update(await load());
    expect(launched()).toBe(true);
    expect(lines.some(([m]) => /up to date/i.test(m))).toBe(false);
  });

  it('a stopped service is not up to date', async () => {
    h.stack[1] = 'caddy h2 sha256:c caddy:2 false';
    await update(await load());
    expect(launched()).toBe(true);
  });

  it('a stack that matches and runs HEAD is a no-op and says what was compared', async () => {
    const { outcome } = await update(await load());
    expect(launched()).toBe(false);
    expect(outcome?.state).toBe('noop');
    expect(outcome?.message).toContain('every service in the stack');
  });

  it('a no-op whose build stamp is not HEAD says nothing was rebuilt', async () => {
    process.env.MANAGER_BUILD_COMMIT = B;
    const { err } = await update(await load());
    expect(launched()).toBe(false);
    expect(err?.message).toContain('Nothing was rebuilt: this stack runs a pulled image (dbm-manager)');
  });

  it('the hint names the whole stack, not one service', async () => {
    h.newHead = B;
    h.helperExit = 1;
    const { err } = await update(await load());
    expect(err?.message).toMatch(/docker compose -f docker-compose\.remote\.yml up -d$/);
  });
});

describe('NM104 a pulled compose file that requires BOT_DOMAIN_BASE', () => {
  const REFUSAL = 'required variable BOT_DOMAIN_BASE is missing a value: set BOT_DOMAIN_BASE in .env';
  const builds = () => h.spawned.filter((c) => c[0] === 'docker');

  it('an empty value fails the update with the text, before the build and the recreate', async () => {
    vi.stubEnv('BOT_DOMAIN_BASE', '');
    h.newHead = B;
    h.dotenvBase = '';
    const mod = await load();
    const { err } = await update(mod);
    expect(err?.message).toBe(`The stack was not rebuilt or recreated: could not read the compose file docker-compose.remote.yml: ${REFUSAL}`);
    expect(builds()).toEqual([]);
    expect(launched()).toBe(false);
    expect(await mod.readLastUpdate()).toMatchObject({ state: 'failed', message: err?.message });
    expect(await mod.updateBlocker()).toContain(REFUSAL);
  });

  it('a value written into .env after the refusal is used, though the running manager still has the empty one', async () => {
    vi.stubEnv('BOT_DOMAIN_BASE', '');
    h.newHead = B;
    h.dotenvBase = 'dbot.example.com';
    const mod = await load();
    expect(await mod.updateBlocker()).toBeNull();
    const { err } = await update(mod);
    expect(err).toBeNull();
    expect(builds()).toHaveLength(1);
    expect(launched()).toBe(true);
  });

  it("a value that only the running manager has is refused, since the recreate helper reads .env alone", async () => {
    vi.stubEnv('BOT_DOMAIN_BASE', 'dbot.example.com');
    h.newHead = B;
    h.dotenvBase = '';
    const mod = await load();
    expect(await mod.updateBlocker()).toContain(REFUSAL);
    expect((await update(mod)).err?.message).toContain(REFUSAL);
    expect(launched()).toBe(false);
  });
});

describe('NM159 "stack not applied" follows the .env that compose reads', () => {
  const pending = async (dotenv: string | null, own: Record<string, string>, hashOf: (value: (name: string) => string) => string, running: string) => {
    if (dotenv !== null) fs.writeFileSync(path.join(h.repo, '.env'), dotenv);
    for (const name of ['BOT_DOMAIN_BASE', 'TZ', 'HOST_DATA_DIR']) { vi.stubEnv(name, ''); delete process.env[name]; }
    for (const [name, value] of Object.entries(own)) vi.stubEnv(name, value);
    h.hashOf = hashOf;
    h.stack = [`manager ${running} sha256:m dbm-manager true`];
    return (await (await load()).getManagerVersion()).stackPending;
  };
  const base = (value: (name: string) => string) => `base-${value('BOT_DOMAIN_BASE')}`;
  const zone = (value: (name: string) => string) => `tz-${value('TZ') || 'UTC'}`;
  const dir = (value: (name: string) => string) => `dir-${value('HOST_DATA_DIR')}`;

  for (const [what, dotenv, own, hashOf, running, expected] of [
    ['a value changed in .env', 'BOT_DOMAIN_BASE=new.example.com\n', { BOT_DOMAIN_BASE: 'old.example.com' }, base, 'base-old.example.com', true],
    ['the same value in .env, in quotes', 'BOT_DOMAIN_BASE="a.example.com"\n', { BOT_DOMAIN_BASE: 'a.example.com' }, base, 'base-a.example.com', false],
    ['another variable of the compose file changed in .env', 'TZ=Europe/Madrid\n', { TZ: 'UTC' }, zone, 'tz-UTC', true],
    ['a value emptied in .env', 'TZ=\n', { TZ: 'Europe/Madrid' }, zone, 'tz-Europe/Madrid', true],
    ["a value only in the manager's own environment", 'HOST_DATA_DIR=/srv\n', { TZ: 'Europe/Madrid' }, zone, 'tz-Europe/Madrid', true],
    ['a data folder changed in .env', 'HOST_DATA_DIR="/new"\n', { HOST_DATA_DIR: '/old' }, dir, 'dir-/old', true],
    ["a data folder only in the manager's own environment, which the helper is given", null, { HOST_DATA_DIR: '/srv/data' }, dir, 'dir-/srv/data', false],
    ['a data folder left empty in .env', 'HOST_DATA_DIR=\nTZ=UTC\n', { HOST_DATA_DIR: '/srv/data' }, dir, 'dir-/srv/data', false],
  ] as const) {
    it(`${what}: ${expected ? 'not applied' : 'applied'}`, async () => {
      expect(await pending(dotenv, own, hashOf, running)).toBe(expected);
    });
  }

  for (const [dotenv, given] of [[null, true], ['HOST_DATA_DIR=\nTZ=UTC\n', true], ['HOST_DATA_DIR="" # none\n', true], ['HOST_DATA_DIR="/srv/data"\n', false], ['TZ=UTC\nexport HOST_DATA_DIR=/srv/data\n', false]] as const) {
    it(`the recreate helper is ${given ? '' : 'not '}given the manager's own data folder with ${JSON.stringify(dotenv)} in .env`, async () => {
      if (dotenv !== null) fs.writeFileSync(path.join(h.repo, '.env'), dotenv);
      vi.stubEnv('HOST_DATA_DIR', '/srv/data');
      h.newHead = B;
      await update(await load());
      const run = h.calls.find((c) => c[1] === 'run') as string[];
      expect(run.filter((a) => a.startsWith('HOST_DATA_DIR='))).toEqual(given ? ['HOST_DATA_DIR=/srv/data'] : []);
    });
  }
});

describe("NM159 an update that would start the manager on another data folder", () => {
  const press = async (dotenv: string, own: string) => {
    fs.writeFileSync(path.join(h.repo, '.env'), dotenv);
    vi.stubEnv('HOST_DATA_DIR', own);
    h.newHead = B;
    const mod = await load();
    return { mod, ...(await update(mod)) };
  };
  const builds = () => h.spawned.filter((c) => c[0] === 'docker');

  it('is refused before the build with both folders, the way back and the steps of a move', async () => {
    const { mod, err } = await press('HOST_DATA_DIR="/new"\n', '/old');
    expect(err?.message).toContain('The stack was not rebuilt or recreated: this manager keeps its bots and their data in /old, and .env now gives HOST_DATA_DIR as /new.');
    expect(err?.message).toContain('set HOST_DATA_DIR in .env back to /old, then update again');
    expect(err?.message).toContain('Move the folder /old to /new');
    expect(err?.message).toContain('docker compose -f docker-compose.remote.yml up -d');
    expect(builds()).toEqual([]);
    expect(launched()).toBe(false);
    expect(await mod.readLastUpdate()).toMatchObject({ state: 'failed', message: err?.message });
  });

  it('a folder name that .env changes without quotes: the way back names them', async () => {
    const { err } = await press('HOST_DATA_DIR=/srv/a\n', '/srv/a$b');
    expect(err?.message).toContain('set HOST_DATA_DIR in .env back to /srv/a$b, written in single quotes, then update again');
    expect(builds()).toEqual([]);
  });

  for (const [dotenv, own] of [['HOST_DATA_DIR=/srv/data/\n', '/srv/data'], ['HOST_DATA_DIR=C:\\dbm\\data\n', 'C:/dbm/data'], ["HOST_DATA_DIR='/srv/a$b'\n", '/srv/a$b']]) {
    it(`goes on when .env writes the same folder as ${dotenv.trim()}`, async () => {
      expect((await press(dotenv, own)).err).toBeNull();
      expect(builds()).toHaveLength(1);
      expect(launched()).toBe(true);
    });
  }

  it("is refused when compose's answer cannot be read, since the folder is then unknown", async () => {
    h.configText = 'not json';
    const { err } = await press('HOST_DATA_DIR=/srv/data\n', '/srv/data');
    expect(err?.message).toContain("can't confirm that the update keeps its data folder /srv/data");
    expect(builds()).toEqual([]);
    expect(launched()).toBe(false);
  });
});

describe('NM159 an Authelia that started before its settings files changed', () => {
  const settings = (at: string) => {
    const file = path.join(h.repo, 'authelia', 'configuration.yml');
    fs.writeFileSync(file, 'a: 1\n');
    fs.utimesSync(file, new Date(at), new Date(at));
    h.want = 'manager h1\nauthelia h2\n';
    h.stack = ['manager h1 sha256:m dbm-manager true', 'authelia h2 sha256:c caddy:2 true'];
  };

  it('reads as a stack not applied, and an update with nothing to pull does not end as up to date', async () => {
    settings('2026-02-01T00:00:01Z');
    const mod = await load();
    expect((await mod.getManagerVersion()).stackPending).toBe(true);
    const { outcome } = await update(mod);
    expect(outcome?.state).toBe('applied');
    expect(launched()).toBe(true);
  });

  it('is restarted, and nothing else reads as pending, while the running manager has an empty value that .env now gives', async () => {
    vi.stubEnv('BOT_DOMAIN_BASE', '');
    h.dotenvBase = 'dbot.example.com';
    settings('2026-02-01T00:00:00.4Z');
    expect((await (await load()).getManagerVersion()).stackPending).toBe(false);
    settings('2026-02-01T00:00:01Z');
    await update(await load());
    expect(h.calls.find((c) => c[1] === 'run')?.at(-1)).toContain('restart authelia');
  });

  it('one that started after them is up to date', async () => {
    settings('2026-02-01T00:00:00.4Z');
    const mod = await load();
    expect((await mod.getManagerVersion()).stackPending).toBe(false);
    expect((await update(mod)).outcome?.state).toBe('noop');
  });
});

describe("NM159 a failed recreate shows the helper's output", () => {
  const failWith = async (log: string) => {
    h.newHead = B;
    h.helperExit = 1;
    h.helperLog = () => log;
    const mod = await load();
    const { err } = await update(mod);
    expect((await mod.readLastUpdate())?.message).toBe(err?.message);
    return err?.message ?? '';
  };

  it('hides what .env holds beside the variables of the compose file, and keeps those', async () => {
    fs.writeFileSync(path.join(h.repo, '.env'), 'BOT_DOMAIN_BASE=dbot.example.com\nMY KEY=hunter2zq\nOTHER="quoted\\zq7"\nloosezq9\n');
    const message = await failWith('failed to read /srv/dbm/.env: line 2: unexpected character " " in variable name "MY KEY=hunter2zq"\n"OTHER=\\"quoted\\\\zq7\\"" loosezq9\nno address for dbot.example.com');
    expect(message).toContain('failed to read /srv/dbm/.env: line 2: unexpected character " " in variable name "MY KEY=***"');
    expect(message).toContain('no address for dbot.example.com');
    expect(message).not.toMatch(/hunter2zq|zq7|loosezq9/);
  });

  it("the refusal of a .env that compose cannot read hides them too", async () => {
    fs.writeFileSync(path.join(h.repo, '.env'), 'MY KEY=hunter2zq\n');
    h.dotenvBase = '';
    const refusal = h.refusal;
    h.refusal = (args) => (args[0] === 'compose' ? 'unexpected character " " in variable name "MY KEY=hunter2zq"' : '');
    try {
      const mod = await load();
      expect(await mod.updateBlocker()).toBe('Could not read the compose file docker-compose.remote.yml: unexpected character " " in variable name "MY KEY=***"');
      expect((await update(mod)).err?.message).toMatch(/could not read the compose file .*"MY KEY=\*\*\*"$/);
    } finally { h.refusal = refusal; }
  });

  it('shows the last 60 lines of a longer output and says how many there were', async () => {
    const message = await failWith([...Array.from({ length: 199 }, (_, i) => `pull ${i + 1}`), 'Error response from daemon: port is already allocated'].join('\n'));
    expect(message).toContain("(the last 60 of the recreate's 200 lines of output)\npull 141\n");
    expect(message).toContain('Error response from daemon: port is already allocated\nFinish it from the host with:');
  });
});

describe('the recreate helper', () => {
  it('a running helper refuses a new update and is never removed', async () => {
    h.helper = 'running';
    h.newHead = B;
    const mod = await load();
    expect(await mod.isUpdateInProgress()).toBe(true);
    const { err } = await update(mod);
    expect(err?.message).toContain('still running');
    expect(h.calls.some((c) => c[1] === 'rm')).toBe(false);
    expect(launched()).toBe(false);
  });

  it('a helper still running at the deadline is reported as running, not as failed', async () => {
    h.newHead = B;
    const mod = await load();
    const orig = h.calls;
    // The helper starts running once launched.
    const realPush = orig.push.bind(orig);
    h.calls.push = (...items: string[][]) => { for (const c of items) if (c[1] === 'run') h.helper = 'running'; return realPush(...items); };
    const { err, outcome } = await update(mod);
    expect(err).toBeNull();
    expect(outcome?.state).toBe('pending');
    expect(outcome?.message).toContain('The recreate is still running (Container dbm-caddy Recreate)');
    expect((await mod.readLastUpdate())?.state).toBe('pending');
  });

  it('a running helper whose damaged log ends in an empty stdout entry shows its last line with text', async () => {
    h.newHead = B;
    const pre = ['2026-12-01T10:00:00Z old 0', '2026-12-01T10:00:01Z old 1', '2026-12-01T10:00:02Z old 2'];
    const post = ['2026-12-01T10:00:07Z Container dbm-caddy Recreated', '2026-12-01T10:00:08Z '];
    h.helperLog = (args) => {
      const start = Math.max(0, pre.length + 1 + post.length - Number(args[args.indexOf('--tail') + 1]));
      return (start > pre.length ? post.slice(start - pre.length - 1) : pre.slice(start)).join('\n');
    };
    const mod = await load();
    const realPush = h.calls.push.bind(h.calls);
    h.calls.push = (...items: string[][]) => { for (const c of items) if (c[1] === 'run') h.helper = 'running'; return realPush(...items); };
    const { outcome } = await update(mod);
    expect(outcome?.state).toBe('pending');
    expect(outcome?.message).toContain('The recreate is still running (Container dbm-caddy Recreated)');
  });
});

describe('the outcome of an update survives the restart', () => {
  const recorded = (state: string, target: string) => {
    fs.mkdirSync(process.env.DATA_DIR as string, { recursive: true });
    fs.writeFileSync(path.join(process.env.DATA_DIR as string, 'manager-update.json'),
      JSON.stringify({ opId: 'op1', state, target, at: '2026-10-24T00:00:00Z', bootId: 'earlier-process' }));
  };

  it('the target is recorded before the recreate', async () => {
    h.newHead = B;
    const mod = await load();
    const targets: string[] = [];
    let atRestart: Promise<unknown> | null = null;
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    const p = mod.runManagerUpdate(() => {}, (t) => { targets.push(t); atRestart = mod.readLastUpdate(); }).catch(() => {});
    for (let i = 0; i < 12; i++) await vi.advanceTimersByTimeAsync(10000);
    await p;
    expect(targets).toEqual([B]);
    expect(await atRestart).toMatchObject({ state: 'restarting', target: B });
  });

  it('a restarted manager whose stamp equals the target reads applied', async () => {
    recorded('restarting', B);
    process.env.MANAGER_BUILD_COMMIT = B;
    expect((await (await load()).readLastUpdate())?.state).toBe('applied');
  });

  it('a restarted manager on another commit reads not-applied', async () => {
    recorded('restarting', B);
    expect(await (await load()).readLastUpdate()).toMatchObject({ state: 'not-applied' });
  });

  it('a restarted unstamped manager reads unknown, never applied', async () => {
    recorded('restarting', B);
    process.env.MANAGER_BUILD_COMMIT = '';
    const lu = await (await load()).readLastUpdate();
    expect(lu?.state).toBe('unstamped');
    expect(lu?.message).toContain('whether the update applied is unknown');
  });

  it('the version answer carries the last update', async () => {
    recorded('restarting', B);
    process.env.MANAGER_BUILD_COMMIT = B;
    const v = await (await load()).getManagerVersion();
    expect(v.lastUpdate).toMatchObject({ opId: 'op1', state: 'applied' });
  });
});

describe('the stack hashes are computed the way the host computes them', () => {
  it('config --hash resolves binds against the host project directory', async () => {
    const v = await (await load()).getManagerVersion();
    expect(h.hashArgs).toEqual(expect.arrayContaining(['--project-directory', '/srv/dbm', '-f', '/repo/docker-compose.remote.yml']));
    expect(v.stackPending).toBe(false);
    expect(v.updateAvailable).toBe(false);
  });

  it('the repo .env is passed as the env file when it exists', async () => {
    fs.writeFileSync(path.join(h.repo, '.env'), 'X=1\n');
    await (await load()).getManagerVersion();
    const i = h.hashArgs.indexOf('--env-file');
    expect(h.hashArgs[i + 1]).toBe('/repo/.env');
  });
});

describe('a recreate still running at the deadline is judged when its helper exits', () => {
  const pendingUpdate = async () => {
    h.newHead = B;
    const mod = await load();
    const realPush = h.calls.push.bind(h.calls);
    h.calls.push = (...items: string[][]) => { for (const c of items) if (c[1] === 'run') h.helper = 'running'; return realPush(...items); };
    const { outcome } = await update(mod);
    expect(outcome?.state).toBe('pending');
    return mod;
  };
  const stored = () => JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR as string, 'manager-update.json'), 'utf8'));

  it('a helper still running keeps the update pending', async () => {
    const mod = await pendingUpdate();
    expect((await mod.readLastUpdate())?.state).toBe('pending');
  });

  it('a helper that exits non-zero reads failed with the whole-stack hint, and the judgement is kept', async () => {
    const mod = await pendingUpdate();
    h.helper = 'exited';
    h.helperExit = 1;
    const lu = await mod.readLastUpdate();
    expect(lu?.state).toBe('failed');
    expect(lu?.message).toContain('docker compose -f docker-compose.remote.yml up -d');
    expect(stored().state).toBe('failed');
  });

  it('a helper that exits 0 with the target image running reads applied', async () => {
    const mod = await pendingUpdate();
    h.helper = 'exited';
    expect(await mod.readLastUpdate()).toMatchObject({ state: 'applied' });
    expect(stored().state).toBe('applied');
  });

  it('a helper that exits 0 while an older image runs reads failed', async () => {
    const mod = await pendingUpdate();
    h.helper = 'exited';
    h.runningImage = 'sha256:old';
    expect((await mod.readLastUpdate())?.state).toBe('failed');
  });

  it('an inspect error other than a missing helper keeps the update pending and records nothing', async () => {
    const mod = await pendingUpdate();
    h.helperErr = 'error during connect: context deadline exceeded';
    expect((await mod.readLastUpdate())?.state).toBe('pending');
    expect(stored().state).toBe('pending');
    h.helperErr = '';
    h.helper = 'exited';
    expect((await mod.readLastUpdate())?.state).toBe('applied');
  });

  it('a helper confirmed missing reads unknown', async () => {
    const mod = await pendingUpdate();
    h.helperErr = 'Error response from daemon: No such container: dbm-self-update';
    expect((await mod.readLastUpdate())?.state).toBe('unknown');
    expect(stored().state).toBe('unknown');
  });
});

describe('a restarted manager also reads the helper', () => {
  const recorded = (state: string, target: string) => {
    fs.mkdirSync(process.env.DATA_DIR as string, { recursive: true });
    fs.writeFileSync(path.join(process.env.DATA_DIR as string, 'manager-update.json'),
      JSON.stringify({ opId: 'op1', state, target, at: '2026-10-24T00:00:00Z', bootId: 'earlier-process', composeFile: 'docker-compose.remote.yml' }));
  };

  it('an Authelia restart that failed (exit 3) is a failure, though the stamp equals the target', async () => {
    recorded('restarting', B);
    process.env.MANAGER_BUILD_COMMIT = B;
    h.helper = 'exited';
    h.helperExit = 3;
    const lu = await (await load()).readLastUpdate();
    expect(lu?.state).toBe('failed');
    expect(lu?.message).toContain('docker compose -f docker-compose.remote.yml restart authelia');
  });

  it('a compose failure on a later service is a failure with the logs and the up hint', async () => {
    recorded('restarting', B);
    process.env.MANAGER_BUILD_COMMIT = B;
    h.helper = 'exited';
    h.helperExit = 1;
    const lu = await (await load()).readLastUpdate();
    expect(lu?.state).toBe('failed');
    expect(lu?.message).toContain('Container dbm-caddy Recreate');
    expect(lu?.message).toContain('up -d');
  });

  it('a helper still running keeps the update pending', async () => {
    recorded('restarting', B);
    process.env.MANAGER_BUILD_COMMIT = B;
    h.helper = 'running';
    expect((await (await load()).readLastUpdate())?.state).toBe('pending');
  });

  it('a helper that exited 0 leaves the judgement to the build stamp', async () => {
    recorded('restarting', B);
    process.env.MANAGER_BUILD_COMMIT = B;
    h.helper = 'exited';
    expect((await (await load()).readLastUpdate())?.state).toBe('applied');
  });
});

describe('NM80 a success message says when the helper removed a stale network endpoint', () => {
  const RECOVERED = 'The stack came up after the stale network endpoints were removed.';
  const NOTE = 'Docker had kept a stale network endpoint from a removed container, so the update removed it and started the stack again.';
  const recoveredLog = () => ['Container dbm-manager Error', '==> Running docker compose up again...', `[ok] ${RECOVERED}`].join('\n');
  const restarted = () => {
    fs.mkdirSync(process.env.DATA_DIR as string, { recursive: true });
    fs.writeFileSync(path.join(process.env.DATA_DIR as string, 'manager-update.json'),
      JSON.stringify({ opId: 'op1', state: 'restarting', target: B, at: '2026-10-24T00:00:00Z', bootId: 'earlier-process', composeFile: 'docker-compose.remote.yml' }));
    process.env.MANAGER_BUILD_COMMIT = B;
    h.helper = 'exited';
  };
  const pendingThenExited = async () => {
    h.newHead = B;
    const mod = await load();
    const realPush = h.calls.push.bind(h.calls);
    h.calls.push = (...items: string[][]) => { for (const c of items) if (c[1] === 'run') h.helper = 'running'; return realPush(...items); };
    const { outcome } = await update(mod);
    expect(outcome?.state).toBe('pending');
    h.helper = 'exited';
    return mod;
  };

  it('after a restart, the applied message names the recovery when the helper log has its success line', async () => {
    restarted();
    h.helperLog = recoveredLog;
    expect(await (await load()).readLastUpdate()).toMatchObject({ state: 'applied', message: `Updated: the manager runs ${B.slice(0, 7)}. ${NOTE}` });
  });

  it('after a restart, the applied message is unchanged when the helper log lacks the line', async () => {
    restarted();
    expect(await (await load()).readLastUpdate()).toMatchObject({ state: 'applied', message: `Updated: the manager runs ${B.slice(0, 7)}.` });
  });

  it('after a restart, the applied message is unchanged when the helper log cannot be read', async () => {
    restarted();
    h.helperLogFails = true;
    expect(await (await load()).readLastUpdate()).toMatchObject({ state: 'applied', message: `Updated: the manager runs ${B.slice(0, 7)}.` });
  });

  it('in the same process, a pending update judged applied names the recovery', async () => {
    const mod = await pendingThenExited();
    h.helperLog = recoveredLog;
    expect(await mod.readLastUpdate()).toMatchObject({ state: 'applied', message: `Update applied without a manager restart. ${NOTE}` });
  });

  it('in the same process, a pending update judged applied is unchanged when the helper log cannot be read', async () => {
    const mod = await pendingThenExited();
    h.helperLogFails = true;
    expect(await mod.readLastUpdate()).toMatchObject({ state: 'applied', message: 'Update applied without a manager restart.' });
  });

  it('an update applied without a restart names the recovery in its outcome and its last update', async () => {
    h.newHead = B;
    h.helperLog = recoveredLog;
    const mod = await load();
    const { outcome } = await update(mod);
    expect(outcome).toEqual({ state: 'applied', message: `Update applied without a manager restart. ${NOTE}` });
    expect((await mod.readLastUpdate())?.message).toBe(`Update applied without a manager restart. ${NOTE}`);
  });

  it('an update applied without a restart keeps its message when the helper log lacks the line', async () => {
    h.newHead = B;
    const { outcome } = await update(await load());
    expect(outcome).toEqual({ state: 'applied', message: 'Update applied without a manager restart.' });
  });
});

describe('the update route', () => {
  const route = async (stub: Record<string, unknown>) => {
    vi.resetModules();
    const events: [string, any][] = [];
    vi.doMock('../../src/webui/server', () => ({ broadcastToClients: (_w: unknown, type: string, data: unknown) => events.push([type, data]) }));
    vi.doMock('../../src/manager/selfUpdate', () => ({
      getManagerVersion: async () => ({}), isUpdateInProgress: () => false, updateBlocker: () => null, updateLaneBlocker: () => null, updateRunning: () => false,
      runManagerUpdate: async () => ({ state: 'noop', message: 'nothing' }), ...stub,
    }));
    const { createManagerRoutes } = await import('../../src/webui/routes/manager');
    const router: any = createManagerRoutes({} as any);
    const layer = router.stack.find((l: any) => l.route?.path === '/update');
    const res: any = { code: 200, body: null, status(c: number) { this.code = c; return this; }, json(b: unknown) { this.body = b; return this; } };
    await layer.route.stack[0].handle({}, res, () => {});
    await new Promise((r) => setImmediate(r));
    vi.doUnmock('../../src/webui/server');
    vi.doUnmock('../../src/manager/selfUpdate');
    return { res, events };
  };

  it('a running update answers 409 inProgress', async () => {
    const { res } = await route({ isUpdateInProgress: () => true });
    expect(res.code).toBe(409);
    expect(res.body).toMatchObject({ success: false, inProgress: true });
  });

  it('a blocker answers 400 with its reason before anything starts', async () => {
    let ran = false;
    const { res } = await route({ updateBlocker: () => 'no build section', runManagerUpdate: async () => { ran = true; return { state: 'noop', message: '' }; } });
    expect(res.code).toBe(400);
    expect(res.body.error).toBe('no build section');
    expect(ran).toBe(false);
  });

  it('every event carries the answered opId', async () => {
    const { res, events } = await route({});
    expect(typeof res.body.opId).toBe('string');
    expect(events.map(([t]) => t)).toEqual(['manager:update-started', 'manager:update-complete']);
    for (const [, d] of events) expect(d.opId).toBe(res.body.opId);
    expect(events[1][1].state).toBe('noop');
  });
});

describe('dbm manager update --wait', () => {
  class Exit extends Error { constructor(public code: number) { super(`exit ${code}`); } }
  type Ws = { onMessage: (m: { type: string; data: unknown }) => void; onOpen?: () => void; onClose?: (r: string) => void };
  const run = async (opts: { versions: unknown[]; open: boolean; dropAfterPost?: boolean; postHangs?: boolean; pending?: boolean }) => {
    const posts: string[] = [];
    const out: string[] = [];
    let ws: Ws | null = null;
    const versions = [...opts.versions];
    const client = {
      request: async (method: string, p: string) => {
        if (method === 'POST') {
          posts.push(p);
          if (opts.postHangs) return new Promise(() => {});
          return { ok: true, status: 200, body: { success: true, opId: 'op1' } };
        }
        const body = versions.length > 1 ? versions.shift() : versions[0];
        return { ok: true, status: 200, body };
      },
      openWs: (onMessage: Ws['onMessage'], onOpen?: () => void, onClose?: (r: string) => void) => {
        ws = { onMessage, onOpen, onClose };
        if (!opts.open) onClose?.('connect ECONNREFUSED');
        return { close: () => {} };
      },
    };
    const exit = vi.spyOn(process, 'exit').mockImplementation(((c: number) => { throw new Exit(c); }) as any);
    const wout = vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out.push(s); return true; }) as any);
    const werr = vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { out.push(s); return true; }) as any);
    try {
      vi.resetModules();
      const { managerUpdate } = await import('../../src/cli/commands');
      const p = managerUpdate({ client: client as any, args: [], flags: { wait: true, timeout: '5' } }, 1);
      if (opts.open) {
        await new Promise((r) => setImmediate(r));
        (ws as Ws | null)?.onOpen?.();
        await new Promise((r) => setTimeout(r, 5));
        if (opts.pending) (ws as Ws | null)?.onMessage({ type: 'manager:update-pending', data: { opId: 'op1', state: 'pending' } });
        if (opts.dropAfterPost || opts.postHangs) {
          // A real exit ends the process inside the ws close handler.
          try { (ws as Ws | null)?.onClose?.('closed (code 1006)'); } catch (e) {
            if (!(e instanceof Exit)) throw e;
            p.catch(() => {});
            return { code: e.code, posts, out: out.join('') };
          }
        }
      }
      let code = -1;
      try { await p; } catch (e) { if (e instanceof Exit) code = e.code; else throw e; }
      return { code, posts, out: out.join('') };
    } finally {
      exit.mockRestore();
      wout.mockRestore();
      werr.mockRestore();
    }
  };

  it('a drop, a new bootId and lastUpdate applied exit 0', async () => {
    const r = await run({ open: true, dropAfterPost: true, versions: [{ bootId: 'b1' }, { bootId: 'b2', lastUpdate: { opId: 'op1', state: 'applied', message: 'Updated' } }] });
    expect(r.code).toBe(0);
    expect(r.posts).toEqual(['/api/manager/update']);
  });

  it('a new bootId whose lastUpdate is not-applied exits 1', async () => {
    const r = await run({ open: true, dropAfterPost: true, versions: [{ bootId: 'b1' }, { bootId: 'b2', lastUpdate: { opId: 'op1', state: 'not-applied' } }] });
    expect(r.code).toBe(1);
  });

  it('update-pending, then a same-bootId lastUpdate failed, exits 1', async () => {
    const r = await run({ open: true, pending: true, versions: [{ bootId: 'b1' }, { bootId: 'b1', lastUpdate: { opId: 'op1', state: 'failed', message: 'recreate failed' } }] });
    expect(r.code).toBe(1);
    expect(r.out).toContain('manager:failed');
  });

  it('update-pending, then a same-bootId lastUpdate applied, exits 0', async () => {
    const r = await run({ open: true, pending: true, versions: [{ bootId: 'b1' }, { bootId: 'b1', lastUpdate: { opId: 'op1', state: 'applied' } }] });
    expect(r.code).toBe(0);
  });

  it('update-pending, then a same-bootId lastUpdate unknown, exits 1', async () => {
    const r = await run({ open: true, pending: true, versions: [{ bootId: 'b1' }, { bootId: 'b1', lastUpdate: { opId: 'op1', state: 'unknown' } }] });
    expect(r.code).toBe(1);
  });

  it('an event stream that never opens sends no POST and says no update was started', async () => {
    const r = await run({ open: false, versions: [{ bootId: 'b1' }] });
    expect(r.posts).toEqual([]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('no update was started');
    expect(r.out).not.toContain('timeout');
  });

  it('a drop while the POST is unanswered says the start cannot be confirmed', async () => {
    const r = await run({ open: true, postHangs: true, versions: [{ bootId: 'b1' }] });
    expect(r.code).toBe(1);
    expect(r.out).toContain('cannot be confirmed');
  });
});
