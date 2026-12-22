import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs the whole setup.sh (and update.sh) in a temporary clone, with every program that reaches the machine replaced by
// a stub on PATH. The stub docker keeps its state in files of $FAKE and writes each call to $FAKE/log.

const root = path.resolve(__dirname, '../..');
const SETUP = process.env.NM90_SETUP || path.join(root, 'setup.sh');
const UPDATE = process.env.NM90_UPDATE || path.join(root, 'update.sh');
const WEB = 'discordbotmanager-remote';
const LOCAL = 'discordbotmanager-standalone';
const HOST = 'auth.dbot.203-0-113-10.sslip.io';
const TIMEOUT = 120_000;

const STUBS: Record<string, string> = {
  docker: `echo "docker $*" >> "$FAKE/log"
proj() { case "$1" in *remote*) echo ${WEB};; *) echo ${LOCAL};; esac; }
case "$1" in
compose)
  [ "$2" = version ] && exit 0
  p=$(proj "$3"); shift 3
  case "$1" in
  build) exit "$(cat "$FAKE/build-exit")";;
  rm) : > "$FAKE/$p"; grep -vx discordbotmanagerapp "$FAKE/running" > "$FAKE/r2"; mv "$FAKE/r2" "$FAKE/running";;
  up) echo discordbotmanagerapp > "$FAKE/$p"; [ $p = ${WEB} ] && printf 'caddy\\nauthelia\\n' >> "$FAKE/$p"; cat "$FAKE/$p" > "$FAKE/running";;
  config) [ $p = ${WEB} ] && echo authelia;;
  esac;;
ps) if [ "$2" = -a ]; then cat "$FAKE/\${4##*=}"; else cat "$FAKE/running"; fi;;
network) if [ "$2" = ls ]; then cat "$FAKE/nets"; else cat "$FAKE/members"; fi;;
volume) exit 1;;
inspect)
  case "$*" in
  *State*) cat "$FAKE/state-$4" 2>/dev/null || echo 'running 2026-12-22T00:00:00Z';;
  *) [ -s "$FAKE/manager-dir" ] || exit 1; echo "HOST_DATA_DIR=$(cat "$FAKE/manager-dir")";;
  esac;;
exec)
  case "$*" in
  *manager/lanes*) cat "$FAKE/lane";;
  *dbm.js*) exit "$(cat "$FAKE/dbm-exit")";;
  *totp*) echo "otpauth://totp/x:admin?secret=ABC";;
  esac;;
logs) cat "$FAKE/caddy-log";;
run)
  case "$*" in
  *argon2*) cat >/dev/null; echo '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA';;
  *) printf 'Random Value: %064d\\n' 7;;
  esac;;
esac
exit 0`,
  curl: 'case "$*" in *--resolve*) exit "$(cat "$FAKE/cert-exit")";; *) echo 203.0.113.10;; esac',
  ufw: `echo "ufw $*" >> "$FAKE/log"
grep -qxF "$*" "$FAKE/ufw-refuses" && { echo "ERROR: problem running"; exit 1; }
case "$*" in status) cat "$FAKE/ufw-status";; *enable) echo "Firewall is active";; *) echo "Rule added";; esac
exit 0`,
  id: 'echo 0',
  sleep: 'exit 0',
  chown: 'exit 0',
  git: 'case "$*" in *rev-parse*) echo abc;; esac; exit 0',
  sysctl: 'echo 1',
  timedatectl: 'echo Europe/Madrid',
  ss: 'exit 0',
  qrencode: 'cat >/dev/null',
};

let tmp: string;
let fake: string;
let bin: string;
let clone: string;
let data: string;
let ssh: string;

const posix = (p: string): string => (process.platform === 'win32' ? `/${p[0].toLowerCase()}${p.slice(2).replace(/\\/g, '/')}` : p);
const set = (name: string, text: string): void => fs.writeFileSync(path.join(fake, name), text);
const stub = (name: string, body: string): void => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
const envFile = (): string => fs.readFileSync(path.join(clone, '.env'), 'utf8');
const saveEnv = (text: string): void => fs.writeFileSync(path.join(clone, '.env'), text);

beforeEach(() => {
  ssh = 'a 1 b 22';
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nm90-'));
  [fake, bin, clone, data] = ['fake', 'bin', 'clone', 'data'].map((d) => path.join(tmp, d));
  for (const d of [fake, bin, clone, path.join(clone, 'authelia')]) fs.mkdirSync(d);
  for (const [name, body] of Object.entries(STUBS)) stub(name, body);
  for (const f of ['docker-compose.remote.yml', 'docker-compose.standalone.yml', 'authelia/users_database.yml']) fs.copyFileSync(path.join(root, f), path.join(clone, f));
  const setup = fs.readFileSync(SETUP, 'utf8');
  expect(setup.split('[ -S /var/run/docker.sock ]')).toHaveLength(2);
  fs.writeFileSync(path.join(clone, 'setup.sh'), setup.replace('[ -S /var/run/docker.sock ]', 'true'));
  fs.copyFileSync(UPDATE, path.join(clone, 'update.sh'));
  for (const f of ['log', 'running', 'nets', 'members', 'manager-dir', 'lane', 'caddy-log', 'ufw-refuses', WEB, LOCAL]) set(f, '');
  for (const f of ['build-exit', 'dbm-exit', 'cert-exit']) set(f, '0');
  set('ufw-status', 'Status: active\n');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Result { status: number | null; out: string; calls: string[] }

function bash(script: string, args: string[], input: string): Result {
  set('log', '');
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE: fake.replace(/\\/g, '/'), PATH: bin + path.delimiter + process.env.PATH, SSH_CONNECTION: ssh };
  for (const k of ['HOST_DATA_DIR', 'DOCKER_HOST', 'TZ']) delete env[k];
  const r = spawnSync('sh', ['-c', 'exec bash "$@"', 'sh', script, ...args], { cwd: clone, env, encoding: 'utf8', input });
  // eslint-disable-next-line no-control-regex
  return { status: r.status, out: `${r.stdout}${r.stderr}`.replace(/\x1b\[\d+m/g, ''), calls: fs.readFileSync(path.join(fake, 'log'), 'utf8').split('\n').filter(Boolean) };
}

// The first answer is the web pages one; a setup.sh that does not ask it is not given it.
function setup(answers: string[], args: string[] = []): Result {
  const asks = fs.readFileSync(path.join(clone, 'setup.sh'), 'utf8').includes('Should this server have web pages');
  return bash('setup.sh', args, (asks ? answers : answers.slice(1)).join('\n') + '\n');
}

const PW = ['secret-pw', 'secret-pw'];
// web pages, data directory, sslip.io, detected IP, email, MFA, password
const yes = (): string[] => ['y', posix(data), '1', '', 'owner@example.com', '', ...PW];
const no = (): string[] => ['n', posix(data)];
const has = (r: Result, text: string): boolean => r.calls.some((c) => c.includes(text));
const upWeb = 'compose -f docker-compose.remote.yml up -d';
const upLocal = 'compose -f docker-compose.standalone.yml up -d';

function installed(project: string, dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'instances.json'), '{}');
  set(project, project === WEB ? 'discordbotmanagerapp\ncaddy\nauthelia\n' : 'discordbotmanagerapp\n');
  set('running', project === WEB ? 'discordbotmanagerapp\ncaddy\nauthelia\n' : 'discordbotmanagerapp\n');
  set('manager-dir', posix(dir));
  if (project !== WEB) return;
  set('nets', 'bridge\ndbm_remote\n');
  set('members', 'discordbotmanagerapp\ncaddy\nauthelia\n');
  fs.mkdirSync(path.join(clone, 'authelia/secrets'), { recursive: true });
  for (const s of ['JWT_SECRET', 'SESSION_SECRET', 'STORAGE_ENCRYPTION_KEY']) fs.writeFileSync(path.join(clone, 'authelia/secrets', s), 'k');
  fs.writeFileSync(path.join(clone, 'authelia/users_database.yml'), 'users: old\n');
  saveEnv(`HOST_DATA_DIR=${posix(dir)}\nAUTHELIA_HOST=${HOST}\nCOOKIE_DOMAIN=${HOST.slice(5)}\nACME_EMAIL=o@example.com\nTZ=UTC\nBOT_DOMAIN_BASE=${HOST.slice(5)}\nACCESS_POLICY=two_factor\n`);
}

describe('setup.sh with web pages: the certificate (M1)', () => {
  it('a certificate Caddy only tried to get is not reported as fine', () => {
    set('cert-exit', '60');
    set('caddy-log', `{"msg":"obtaining certificate","identifier":"${HOST}"}\n`);
    const r = setup(yes());
    expect(r.out).toContain(`The certificate of ${HOST} can't be confirmed yet`);
    expect(r.out).not.toMatch(/\[ok\].*certificate/i);
    expect(r.status).toBe(0);
  }, TIMEOUT);

  it('Caddy obtained one for the login page: fine; for another host: not confirmed', () => {
    set('cert-exit', '35');
    set('caddy-log', `{"msg":"certificate obtained successfully","identifier":"${HOST}"}\n`);
    expect(setup(yes()).out).toContain(`[ok] Caddy obtained the certificate of ${HOST}.`);
    set('caddy-log', '{"msg":"certificate obtained successfully","identifier":"shop.example.com"}\n');
    expect(setup(['', '', '', '', '', '']).out).toContain("can't be confirmed yet");
  }, TIMEOUT);

  it("another site's failure on the same Caddy is not reported as this one's", () => {
    set('cert-exit', '35');
    set('caddy-log', '{"msg":"could not get certificate from issuer","identifier":"shop.example.com"}\n');
    const r = setup(yes());
    expect(r.out).toContain(`The certificate of ${HOST} can't be confirmed yet`);
    expect(r.out).not.toContain('Caddy could not get a certificate');
  }, TIMEOUT);

  it('a failure warns, with the command to read why', () => {
    set('cert-exit', '35');
    set('caddy-log', `{"msg":"obtaining certificate"}\n{"msg":"could not get certificate from issuer","identifier":"${HOST}"}\n`);
    const r = setup(yes());
    expect(r.out).toMatch(/\[!\] Caddy could not get a certificate.*sudo docker logs caddy/);
  }, TIMEOUT);

  it('a re-run that leaves Caddy running, with no new log line, tests the certificate itself', () => {
    installed(WEB, data);
    const r = setup(['', '', '', '', '', '']);
    expect(r.out).toContain(`[ok] The certificate of ${HOST} is in place.`);
    expect(r.status).toBe(0);
  }, TIMEOUT);
});

describe('setup.sh asks its services before "Done." (M2)', () => {
  it('says Done only after the manager answered dbm and caddy and authelia stayed up', () => {
    const r = setup(yes());
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Done.');
    expect(has(r, 'exec discordbotmanagerapp node /app/dist/cli/dbm.js bots list')).toBe(true);
  }, TIMEOUT);

  for (const [web, answers] of [[true, yes], [false, no]] as const) {
    it(`a manager that does not answer is named and the script fails (${web ? 'with' : 'without'} web pages)`, () => {
      set('dbm-exit', '1');
      const r = setup(answers());
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('The manager does not answer. Look at it with: sudo docker logs --tail 50 discordbotmanagerapp');
      expect(r.out).not.toContain('Done.');
    }, TIMEOUT);
  }

  it('an Authelia that keeps restarting is named and the script fails', () => {
    set('state-authelia', 'restarting 2026-12-22T00:00:00Z\n');
    const r = setup(yes());
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('authelia does not stay running. Look at it with: sudo docker logs --tail 50 authelia');
    expect(r.out).toContain('[ok] caddy is running.');
    expect(r.out).not.toContain('Done.');
  }, TIMEOUT);
});

describe('setup.sh and the folder that holds the data (M3)', () => {
  it('another folder than the saved one stops, says how to move it, and changes nothing', () => {
    installed(WEB, data);
    const before = envFile();
    const other = `${posix(data)}2`;
    const r = setup(['', other, '', '', '', '']);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(`keeps its bots and their data in ${posix(data)}, not in ${other}`);
    expect(r.out).toContain(`sudo mv -T "${posix(data)}" "${other}"`);
    expect(envFile()).toBe(before);
    expect(fs.existsSync(`${data}2`)).toBe(false);
    expect(has(r, ' up -d')).toBe(false);
  }, TIMEOUT);

  it('an empty saved folder may be left for another', () => {
    installed(LOCAL, data);
    fs.rmSync(path.join(data, 'instances.json'));
    const r = setup(['', `${posix(data)}2`]);
    expect(r.status, r.out).toBe(0);
    expect(envFile()).toContain(`HOST_DATA_DIR=${posix(data)}2\n`);
  }, TIMEOUT);

  it('with no .env, Enter keeps the folder of the manager container, and another folder stops', () => {
    installed(LOCAL, data);
    const r = setup(['', '']);
    expect(r.status, r.out).toBe(0);
    expect(envFile()).toContain(`HOST_DATA_DIR=${posix(data)}\n`);
    fs.rmSync(path.join(clone, '.env'));
    const other = setup(['', `${posix(data)}2`]);
    expect(other.status).not.toBe(0);
    expect(fs.existsSync(path.join(clone, '.env'))).toBe(false);
  }, TIMEOUT);
});

describe('setup.sh when .env and the manager container name two folders with files', () => {
  let saved: string;
  beforeEach(() => {
    installed(LOCAL, data);
    saved = path.join(tmp, 'saved');
    fs.mkdirSync(saved);
    fs.writeFileSync(path.join(saved, 'instances.json'), '{}');
    saveEnv(`HOST_DATA_DIR=${posix(saved)}\nTZ=UTC\n`);
  });

  it("Enter keeps the container's folder and goes on", () => {
    const r = setup(['', '']);
    expect(r.status, r.out).toBe(0);
    expect(envFile()).toContain(`HOST_DATA_DIR=${posix(data)}\n`);
  }, TIMEOUT);

  it("the folder of .env stops, and the message names the container's", () => {
    const r = setup(['', posix(saved)]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(`keeps its bots and their data in ${posix(data)}, not in ${posix(saved)}`);
    expect(has(r, ' up -d')).toBe(false);
  }, TIMEOUT);
});

describe('setup.sh without web pages (M4)', () => {
  it('asks only for the data directory, opens no 80 or 443, writes two values and starts the standalone stack', () => {
    const r = setup(no());
    expect(r.status, r.out).toBe(0);
    expect(envFile()).toBe(`HOST_DATA_DIR=${posix(data)}\nTZ=Europe/Madrid\n`);
    expect(has(r, upLocal)).toBe(true);
    expect(has(r, 'docker-compose.remote.yml')).toBe(false);
    expect(r.calls.filter((c) => /^ufw allow/.test(c))).toEqual(['ufw allow 22/tcp']);
    expect(fs.existsSync(path.join(clone, 'authelia/secrets'))).toBe(false);
    expect(fs.readFileSync(path.join(clone, 'authelia/users_database.yml'), 'utf8')).toContain('REPLACE_WITH_GENERATED_HASH');
    expect(r.out).toContain('Done.');
  }, TIMEOUT);

  it('Enter means yes on a new server, and keeps the earlier answer on a re-run', () => {
    expect(has(setup(['', ...yes().slice(1)]), upWeb)).toBe(true);
    saveEnv(`HOST_DATA_DIR=${posix(data)}\nTZ=UTC\n`);
    set(WEB, '');
    set('running', '');
    const again = setup(['', '']);
    expect(has(again, upLocal)).toBe(true);
    expect(has(again, upWeb)).toBe(false);
  }, TIMEOUT);

  it('from yes to no: builds, then takes the web containers down, keeps networks and volumes, and starts the other set', () => {
    installed(WEB, data);
    const r = setup(['n', '']);
    expect(r.status, r.out).toBe(0);
    const at = (t: string): number => r.calls.findIndex((c) => c.includes(t));
    const order = ['compose -f docker-compose.standalone.yml build', 'manager/lanes', 'compose -f docker-compose.remote.yml rm -s -f', upLocal].map(at);
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(r.calls.some((c) => / down( |$)|network rm|volume rm/.test(c))).toBe(false);
    expect(fs.readFileSync(path.join(fake, WEB), 'utf8')).toBe('');
    expect(fs.existsSync(path.join(data, 'instances.json'))).toBe(true);
    expect(fs.readFileSync(path.join(clone, 'authelia/users_database.yml'), 'utf8')).toBe('users: old\n');
    expect(r.out).toContain('sudo ufw delete allow 80/tcp');
  }, TIMEOUT);

  it('from no to yes: takes the standalone manager down, keeps the earlier password, and starts the web stack', () => {
    installed(WEB, data);
    expect(setup(['n', '']).status).toBe(0);
    const r = setup(['y', '', '1', '', 'owner@example.com', '']);
    expect(r.status, r.out).toBe(0);
    expect(has(r, 'compose -f docker-compose.standalone.yml rm -s -f')).toBe(true);
    expect(has(r, upWeb)).toBe(true);
    expect(fs.readFileSync(path.join(fake, LOCAL), 'utf8')).toBe('');
    expect(envFile()).toContain(`AUTHELIA_HOST=${HOST}\n`);
    expect(fs.readFileSync(path.join(clone, 'authelia/users_database.yml'), 'utf8')).toBe('users: old\n');
  }, TIMEOUT);

  it('a build that fails leaves the present stack and .env as they are', () => {
    installed(WEB, data);
    const before = envFile();
    set('build-exit', '1');
    const r = setup(['n', '']);
    expect(r.status).not.toBe(0);
    expect(has(r, ' rm -s -f')).toBe(false);
    expect(envFile()).toBe(before);
  }, TIMEOUT);

  it('names the other sites on the web network first; Enter leaves everything, y goes on', () => {
    installed(WEB, data);
    set('members', 'discordbotmanagerapp\ncaddy\nother-site\nauthelia\n');
    const before = envFile();
    const kept = setup(['n', '', '']);
    expect(kept.status).not.toBe(0);
    expect(kept.out).toMatch(/^ {6}other-site$/m);
    expect(kept.out).not.toMatch(/^ {6}caddy$/m);
    expect(has(kept, ' rm -s -f')).toBe(false);
    expect(envFile()).toBe(before);
    const gone = setup(['n', 'y', '']);
    expect(gone.status, gone.out).toBe(0);
    expect(has(gone, 'compose -f docker-compose.remote.yml rm -s -f')).toBe(true);
  }, TIMEOUT);

  // update.sh needs sha256sum and the pull; both are stubs or coreutils here.
  it('update.sh updates the stack of the last answer, also while the manager is not running', () => {
    expect(setup(yes()).status).toBe(0);
    expect(has(bash('update.sh', [], ''), upWeb)).toBe(true);
    expect(setup(['n', '']).status).toBe(0);
    set('running', '');
    const r = bash('update.sh', [], '');
    expect(r.status, r.out).toBe(0);
    expect(has(r, upLocal)).toBe(true);
    expect(has(r, upWeb)).toBe(false);
  }, TIMEOUT);
});

describe('setup.sh: the lows', () => {
  it('--reset-password writes nothing while the manager is busy', () => {
    installed(WEB, data);
    const before = envFile();
    set('lane', 'an update is running on a\n');
    const r = setup(['', '', '', '', '', '', ...PW], ['--reset-password']);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('The stack was not recreated: an update is running on a');
    expect(fs.readFileSync(path.join(clone, 'authelia/users_database.yml'), 'utf8')).toBe('users: old\n');
    expect(envFile()).toBe(before);
    expect(r.calls.some((c) => c.startsWith('ufw'))).toBe(false);
    set('lane', '');
    expect(setup(['', '', '', '', '', '', ...PW], ['--reset-password']).status).toBe(0);
    expect(fs.readFileSync(path.join(clone, 'authelia/users_database.yml'), 'utf8')).toContain('$argon2id$');
  }, TIMEOUT);

  it('shows what ufw answered, and reports no open port it refused', () => {
    set('ufw-refuses', 'allow 443/tcp\n');
    const r = setup(yes());
    expect(r.out).toContain('ufw allow 80/tcp: Rule added');
    expect(r.out).toContain('ufw allow 443/tcp failed: ERROR: problem running');
    expect(r.out).toContain('Allowed: SSH (22), 80/tcp, 443/udp.');
    expect(r.out).not.toMatch(/\[ok\].*ufw/);
  }, TIMEOUT);

  it('does not enable the firewall when ufw refuses the SSH port', () => {
    set('ufw-refuses', 'allow 22/tcp\n');
    const r = setup(no());
    expect(r.out).toContain('The firewall was not enabled');
    expect(r.calls.some((c) => c.includes('enable'))).toBe(false);
  }, TIMEOUT);

  it('allows only the port SSH listens on', () => {
    ssh = 'a 1 b 2222';
    const r = setup(no());
    expect(r.calls.filter((c) => /^ufw allow/.test(c))).toEqual(['ufw allow 2222/tcp']);
    expect(r.out).toContain('Allowed: SSH (2222).');
  }, TIMEOUT);

  it('does not enable the firewall when no SSH port was found', () => {
    ssh = '';
    const file = path.join(clone, 'setup.sh');
    const text = fs.readFileSync(file, 'utf8');
    expect(text.split('/etc/ssh/sshd_config')).toHaveLength(2);
    fs.writeFileSync(file, text.replace('/etc/ssh/sshd_config', '/nonexistent/sshd_config'));
    const r = setup(no());
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('The firewall was not enabled');
    expect(r.calls.some((c) => /^ufw .*(allow|enable)/.test(c))).toBe(false);
  }, TIMEOUT);

  it("a firewall that stays inactive can't be confirmed", () => {
    set('ufw-status', 'Status: inactive\n');
    const r = setup(no());
    expect(r.out).toContain("so this server's firewall can't be confirmed");
    expect(r.out).not.toMatch(/\[ok\].*ufw/);
  }, TIMEOUT);

  it('the Docker install waits for the package lock and hands apt a lock timeout', () => {
    const text = fs.readFileSync(path.join(clone, 'setup.sh'), 'utf8');
    const start = text.indexOf('wait_for_apt() {');
    expect(start).toBeGreaterThan(0);
    const fns = text.slice(start, text.indexOf('project_of() {'));
    stub('apt-get', 'echo "apt-get $*" >> "$FAKE/log"\n[ "$(grep -c "^apt-get" "$FAKE/log")" -ge 3 ] && exit 0\necho "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 7"; exit 100');
    stub('curl', `echo 'echo "installer $(cat "$APT_CONFIG")" >> "$FAKE/log"'`);
    fs.writeFileSync(path.join(clone, 'fns.sh'), `set -uo pipefail\ninfo() { echo "$*"; }; warn() { echo "$*"; }; die() { echo "$*"; exit 1; }\n${fns}\ninstall_docker\n`);
    const r = bash('fns.sh', [], '');
    expect(r.status, r.out).toBe(0);
    expect(r.calls.filter((c) => c.startsWith('apt-get update'))).toHaveLength(3);
    expect(r.calls.at(-1)).toBe('installer DPkg::Lock::Timeout "600";');
    expect(r.out.match(/Waiting for it to finish/g)).toHaveLength(1);
  }, TIMEOUT);
});

describe('the README on installing a server', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');

  it('refreshes the package lists before it installs git (M5)', () => {
    expect(readme).toMatch(/^sudo apt-get update && sudo apt-get install -y git\b/m);
    expect(readme).not.toMatch(/^sudo apt-get install -y git/m);
  });

  it('says that the first question can leave the web pages out', () => {
    expect(readme).toContain('Should this server have web pages for its bots?');
  });
});
