import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Runs the whole setup.sh (and update.sh) in a temporary clone, with every program that reaches the machine replaced by
// a stub on PATH. The stub docker keeps its state in files of $FAKE and writes each call to $FAKE/log. Like compose, it
// refuses a file that requires a value the shell and .env leave empty, and takes the shell's value before .env's.
// Authelia started at $FAKE/started, or long after every file.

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
  p=$(proj "$3")
  for v in BOT_DOMAIN_BASE AUTHELIA_HOST COOKIE_DOMAIN ACME_EMAIL; do
    asks=$(sed -n "s/.*[$]{$v:?\\([^}]*\\)}.*/\\1/p" "$3" | head -n1)
    if val=$(printenv "$v"); then :; else val=$(sed -n "s/^$v=//p" .env 2>/dev/null); fi
    if [ -n "$asks" ] && [ -z "$val" ]; then echo "required variable $v is missing a value: $asks" >&2; exit 1; fi
  done
  shift 3
  case "$1" in
  build) exit "$(cat "$FAKE/build-exit")";;
  rm) : > "$FAKE/$p"; grep -vx discordbotmanagerapp "$FAKE/running" > "$FAKE/r2"; mv "$FAKE/r2" "$FAKE/running";;
  restart) exit "$(cat "$FAKE/restart-exit")";;
  up) [ "$(cat "$FAKE/up-exit")" = 0 ] || exit 1; env | grep zq7 >> "$FAKE/log"; echo discordbotmanagerapp > "$FAKE/$p"; [ $p = ${WEB} ] && printf 'caddy\\nauthelia\\n' >> "$FAKE/$p"; cat "$FAKE/$p" > "$FAKE/running";;
  config) case "$*" in *--images*) echo manager-image;; config) printf 'services:\\n  discordbotmanagerapp:\\n    build:\\n      context: .\\n';; *) [ $p = ${WEB} ] && echo authelia;; esac;;
  esac;;
ps) if [ "$2" = -a ]; then cat "$FAKE/\${4##*=}"; else cat "$FAKE/running"; fi;;
network) if [ "$2" = ls ]; then cat "$FAKE/nets"; else cat "$FAKE/members"; fi;;
volume) exit 1;;
inspect)
  case "$*" in
  '-f {{.State.StartedAt}} authelia'|'inspect -f {{.State.StartedAt}} authelia') cat "$FAKE/started" 2>/dev/null || echo 2099-01-01T00:00:00.123456789Z;;
  *State*) cat "$FAKE/state-$4" 2>/dev/null || echo 'running 2026-12-22T00:00:00Z';;
  *) [ -s "$FAKE/manager-dir" ] || exit 1; printf 'HOST_DATA_DIR=%s\\n' "$(cat "$FAKE/manager-dir")";;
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
  *'--entrypoint sh manager-image'*) echo whole;;
  *argon2*) env | grep zq7 >> "$FAKE/log"; cat >> "$FAKE/hashed"; [ -e "$FAKE/no-hash" ] || echo '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$new'$(grep -c '' "$FAKE/hashed");;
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
  getent: 'grep "^$2 " "$FAKE/dns" | sed "s/^[^ ]* //"',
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
const usersFile = (): string => path.join(clone, 'authelia/users_database.yml');
const users = (): string => fs.readFileSync(usersFile(), 'utf8');
const hashed = (): string[] => fs.readFileSync(path.join(fake, 'hashed'), 'utf8').split('\n').slice(0, -1);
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
  fs.copyFileSync(path.join(root, 'image-check.sh'), path.join(clone, 'image-check.sh'));
  for (const f of ['log', 'running', 'nets', 'members', 'manager-dir', 'lane', 'caddy-log', 'ufw-refuses', 'hashed', 'dns', WEB, LOCAL]) set(f, '');
  for (const f of ['up-exit', 'restart-exit', 'build-exit', 'dbm-exit', 'cert-exit']) set(f, '0');
  set('ufw-status', 'Status: active\n');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Result { status: number | null; out: string; calls: string[] }

function bash(script: string, args: string[], input: string): Result {
  set('log', '');
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE: fake.replace(/\\/g, '/'), PATH: bin + path.delimiter + process.env.PATH, SSH_CONNECTION: ssh };
  for (const k of ['HOST_DATA_DIR', 'DOCKER_HOST', 'TZ', 'BOT_DOMAIN_BASE', 'AUTHELIA_HOST', 'COOKIE_DOMAIN', 'ACME_EMAIL']) delete env[k];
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
const DEVS_PW = ['devs-pw', 'devs-pw'];
const KEEP = ['', '', '', '', '', ''];
const HASH = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$';
const account = (name: string, display: string, hash: string, group: string): string =>
  `  ${name}:\n    disabled: false\n    displayname: '${display}'\n    password: '${hash}'\n    email: 'o@example.com'\n    groups:\n      - '${group}'\n`;
const ADMIN = account('admin', 'Administrator', `${HASH}oldadmin`, 'admins');
const DEVS = account('devs', 'Devs', `${HASH}olddevs`, 'devs');
const ACCOUNTS = `users:\n${ADMIN}${DEVS}`;
// web pages, data directory, sslip.io, detected IP, email, MFA, admin password, devs' password
const yes = (): string[] => ['y', posix(data), '1', '', 'owner@example.com', '', ...PW, ...DEVS_PW];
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
  fs.writeFileSync(usersFile(), ACCOUNTS);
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

  it.each(['$b', '#b', "'b", '"b', '\\b', '`b'])('a folder name with %s, which .env would change, stops before anything is changed', (tail) => {
    const r = setup(['', `${posix(data)}${tail}`, '', '', '', '']);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('Data directory must not hold $, #, a quote or a backslash');
    expect(fs.existsSync(path.join(clone, '.env'))).toBe(false);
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

describe('setup.sh run again on a folder whose name docker compose would change without quotes (NM174)', () => {
  const REFUSED = 'Data directory must not hold $, #, a quote or a backslash';
  const UNWRITABLE = 'holds a single quote or ends in a backslash, and this script cannot write such a name into .env';
  const line = (): string => envFile().split('\n')[0];
  const refusedAsItWas = (r: Result, text: string, before: string): void => {
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(text);
    expect(envFile()).toBe(before);
    expect(has(r, ' up -d')).toBe(false);
  };
  // Windows allows no " and no backslash in a folder's name.
  const TAILS = process.platform === 'win32' ? ['$b', '#b', '`b', ' #b'] : ['$b', '#b', '`b', ' #b', '"b', '\\b'];

  for (const web of [true, false]) {
    it.each(TAILS)(`%s in single quotes: Enter keeps the folder and the quotes (${web ? 'with' : 'without'} web pages)`, (tail) => {
      const dir = `${data}${tail}`;
      installed(web ? WEB : LOCAL, dir);
      const own = `HOST_DATA_DIR='${posix(dir)}'`;
      saveEnv(web ? envFile().replace(/^HOST_DATA_DIR=.*$/m, () => own) : `${own}\nTZ=UTC\n`);
      const r = setup(web ? KEEP : ['', '']);
      expect(r.status, r.out).toBe(0);
      expect(line()).toBe(own);
      expect(r.out).toContain(`Data dir ready: ${posix(dir)} (`);
      expect(fs.readdirSync(tmp).filter((f) => f.startsWith('data'))).toEqual([`data${tail}`]);
    }, TIMEOUT);
  }

  it('the same with no manager container, by Enter and by its typed name', () => {
    const dir = posix(`${data}$b`);
    for (const answer of ['', dir]) {
      saveEnv(`HOST_DATA_DIR='${dir}'\nTZ=UTC\n`);
      const r = setup(['', answer]);
      expect(r.status, r.out).toBe(0);
      expect(line()).toBe(`HOST_DATA_DIR='${dir}'`);
    }
  }, TIMEOUT);

  it('the folder of the manager container is kept when .env names none', () => {
    installed(LOCAL, `${data}$b`);
    const r = setup(['', '']);
    expect(r.status, r.out).toBe(0);
    expect(line()).toBe(`HOST_DATA_DIR='${posix(data)}$b'`);
  }, TIMEOUT);

  it('without quotes compose reads another folder: the one the container uses is kept, and with no container the name is refused', () => {
    installed(LOCAL, data);
    const before = `HOST_DATA_DIR=${posix(data)}$b\nTZ=UTC\n`;
    saveEnv(before);
    refusedAsItWas(setup(['', `${posix(data)}$b`]), REFUSED, before);
    const kept = setup(['', '']);
    expect(kept.status, kept.out).toBe(0);
    expect(line()).toBe(`HOST_DATA_DIR=${posix(data)}`);
    saveEnv(before);
    set('manager-dir', '');
    refusedAsItWas(setup(['', '']), REFUSED, before);
    expect(fs.existsSync(`${data}$b`)).toBe(false);
  }, TIMEOUT);

  it.each([['without quotes', ''], ['in double quotes', '"']])('a name %s whose own folder holds files, with no container: stops whatever the answer, and says how .env keeps it', (_name, q) => {
    const dir = `${posix(data)}$b`;
    installed(LOCAL, `${data}$b`);
    set('manager-dir', '');
    const before = `HOST_DATA_DIR=${q}${dir}${q}  # mine\nTZ=UTC\n`;
    saveEnv(before);
    for (const answer of ['', `${posix(data)}2`]) refusedAsItWas(setup(['', answer]), `The folder ${dir} holds files, but HOST_DATA_DIR in .env is not written so that docker compose reads exactly that folder from it. If ${dir} is the data folder, write HOST_DATA_DIR='${dir}' in .env, with the single quotes,`, before);
    expect(fs.existsSync(`${data}2`)).toBe(false);
    saveEnv(`HOST_DATA_DIR='${dir}'\nTZ=UTC\n`);
    const r = setup(['', '']);
    expect(r.status, r.out).toBe(0);
  }, TIMEOUT);

  it('the same for a name with a single quote: the answer does not give a line that compose cannot read', () => {
    const dir = `${posix(data)}'b$c`;
    installed(LOCAL, `${data}'b$c`);
    set('manager-dir', '');
    const before = `HOST_DATA_DIR=${dir}\nTZ=UTC\n`;
    saveEnv(before);
    const r = setup(['', '']);
    refusedAsItWas(r, 'A name that holds a single quote or ends in a backslash cannot be written there: rename the folder,', before);
    expect(r.out).not.toContain("write HOST_DATA_DIR='");
  }, TIMEOUT);

  it('the commands that move such a folder name it so that a shell keeps the name', () => {
    const dir = `${posix(data)}$b`, other = `${posix(data)}2`;
    installed(LOCAL, `${data}$b`);
    const before = `HOST_DATA_DIR='${dir}'\nTZ=UTC\n`;
    saveEnv(before);
    refusedAsItWas(setup(['', other]), `sudo mv -T '${dir}' "${other}" && sudo ln -s "${other}" '${dir}'`, before);
    const text = fs.readFileSync(path.join(clone, 'setup.sh'), 'utf8');
    const fn = text.slice(text.indexOf('for_shell() {'), text.indexOf('# Stops when the folder that .env spells out'));
    const names = ['/srv/a b', '/srv/a$b', "/srv/a'$b", '/srv/a"b', '/srv/a\\b', '/srv/a`b', '/srv/a!b'];
    fs.writeFileSync(path.join(clone, 'fns.sh'), `${fn}\nwhile IFS= read -r n; do eval "printf '%s\\n' $(for_shell "$n")"; done\n`);
    expect(bash('fns.sh', [], `${names.join('\n')}\n`).out.trim().split('\n')).toEqual(names);
  }, TIMEOUT);

  it('another folder with such a name stays refused', () => {
    installed(LOCAL, `${data}$b`);
    const before = `HOST_DATA_DIR='${posix(data)}$b'\nTZ=UTC\n`;
    saveEnv(before);
    refusedAsItWas(setup(['', `${posix(data)}$c`]), REFUSED, before);
  }, TIMEOUT);

  it.each(["'b", 'b\\'])('a folder in use named with %s cannot be written, and the answer says so', (tail) => {
    set('manager-dir', `${posix(data)}${tail}`);
    const before = `HOST_DATA_DIR=${posix(data)}${tail}\nTZ=UTC\n`;
    saveEnv(before);
    refusedAsItWas(setup(['n', '']), `The data directory ${posix(data)}${tail} ${UNWRITABLE}`, before);
  }, TIMEOUT);

  it.each([
    ['single quotes', "'DIR'", 'DIR'],
    ['double quotes and a comment', '"DIR"  # mine', 'DIR'],
    ['a blank inside', 'DIR two', 'DIR two'],
    ['a comment and a blank at the end', 'DIR two # costs $5 ', 'DIR two'],
  ])('a value with %s is read as compose reads it', (_name, value, folder) => {
    const put = (text: string): string => text.replace('DIR', () => posix(data));
    saveEnv(`HOST_DATA_DIR=${put(value)}\nTZ=UTC\n`);
    const r = setup(['', '']);
    expect(r.status, r.out).toBe(0);
    expect(line()).toBe(`HOST_DATA_DIR=${put(folder)}`);
  }, TIMEOUT);

  it('a blank at the end of the name is kept by the quotes', () => {
    const text = fs.readFileSync(path.join(clone, 'setup.sh'), 'utf8');
    const fns = text.slice(text.indexOf('saved_data_dir_of_env() {'), text.indexOf('# Stops when an earlier install keeps'));
    fs.writeFileSync(path.join(clone, 'fns.sh'), `env_get() { printf '%s\\n' "$V"; }\n${fns}\nV="'/srv/a '"; d="$(saved_data_dir_of_env)"; echo "[$d]"; env_folder "$d"\n`);
    expect(bash('fns.sh', [], '').out).toBe("[/srv/a ]\n'/srv/a '");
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
    expect(users()).toContain('REPLACE_WITH_GENERATED_HASH');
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
    expect(users()).toBe(ACCOUNTS);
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
    expect(users()).toBe(ACCOUNTS);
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

  // git is a stub here, so update.sh pulls nothing.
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

describe('a remote stack whose .env has no BOT_DOMAIN_BASE (NM104)', () => {
  const REFUSAL = "required variable BOT_DOMAIN_BASE is missing a value: set BOT_DOMAIN_BASE in .env to the name the bots' web addresses end in, e.g. dbot.example.com";
  const changing = (r: Result): string[] => r.calls.filter((c) => / (up|rm|restart|stop|down|disconnect) ?/.test(c));
  const without = (): string => {
    installed(WEB, data);
    saveEnv(envFile().replace(/^BOT_DOMAIN_BASE=.*$/m, 'BOT_DOMAIN_BASE='));
    return envFile();
  };

  it('update.sh stops at the build with the text, and the stack was not touched', () => {
    without();
    const r = bash('update.sh', [], '');
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(REFUSAL);
    expect(r.out).toContain('docker compose build failed.');
    expect(changing(r)).toEqual([]);
  }, TIMEOUT);

  it('stack-recover.sh passes the text on and removes nothing', () => {
    without();
    fs.copyFileSync(path.join(root, 'stack-recover.sh'), path.join(clone, 'stack-recover.sh'));
    const r = bash('stack-recover.sh', ['', 'docker-compose.remote.yml', 'up', '-d'], '');
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(REFUSAL);
    expect(changing(r)).toEqual([]);
  }, TIMEOUT);

  it('setup.sh sets the value before compose reads the file, so a re-run repairs the stack', () => {
    without();
    const r = setup(KEEP);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain(REFUSAL);
    expect(has(r, upWeb)).toBe(true);
    expect(envFile()).toContain(`BOT_DOMAIN_BASE=${HOST.slice(5)}\n`);
  }, TIMEOUT);

  it('setup.sh takes such a web stack down when the answer is no', () => {
    without();
    const r = setup(['n', '']);
    expect(r.status, r.out).toBe(0);
    expect(fs.readFileSync(path.join(fake, WEB), 'utf8')).toBe('');
    expect(has(r, upLocal)).toBe(true);
  }, TIMEOUT);

  it('setup.sh passes a refusal on before it stops the present stack', () => {
    installed(LOCAL, data);
    saveEnv(`HOST_DATA_DIR=${posix(data)}\nTZ=UTC\n`);
    const before = envFile();
    const file = path.join(clone, 'setup.sh');
    const text = fs.readFileSync(file, 'utf8');
    expect(text.split('export AUTHELIA_HOST COOKIE_DOMAIN ACME_EMAIL BOT_DOMAIN_BASE ACCESS_POLICY')).toHaveLength(2);
    fs.writeFileSync(file, text.replace('ACME_EMAIL BOT_DOMAIN_BASE ACCESS_POLICY; fi', 'ACME_EMAIL ACCESS_POLICY; fi'));
    const r = setup(yes());
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(REFUSAL);
    expect(r.out).toContain('The present stack was left as it is.');
    expect(changing(r)).toEqual([]);
    expect(envFile()).toBe(before);
  }, TIMEOUT);
});

describe('a remote stack whose .env lacks a name of the login page or the certificates (NM159)', () => {
  for (const name of ['AUTHELIA_HOST', 'COOKIE_DOMAIN', 'ACME_EMAIL']) {
    const without = (): void => {
      installed(WEB, data);
      saveEnv(envFile().replace(new RegExp(`^${name}=.*$`, 'm'), `${name}=`));
    };

    it(`${name}: update.sh stops at the build with the text, and the stack was not touched`, () => {
      without();
      const r = bash('update.sh', [], '');
      expect(r.status).not.toBe(0);
      expect(r.out).toContain(`required variable ${name} is missing a value: set ${name} in .env to `);
      expect(r.out).toContain('docker compose build failed.');
      expect(r.calls.filter((c) => / (up|rm|restart|stop|down) ?/.test(c))).toEqual([]);
    }, TIMEOUT);

    it(`${name}: setup.sh repairs the stack, and takes it down when the answer is no`, () => {
      without();
      const r = setup(['y', '', '1', '', 'o@example.com', '']);
      expect(r.status, r.out).toBe(0);
      expect(has(r, upWeb)).toBe(true);
      expect(envFile()).toMatch(new RegExp(`^${name}=\\S+$`, 'm'));
      without();
      const gone = setup(['n', '']);
      expect(gone.status, gone.out).toBe(0);
      expect(fs.readFileSync(path.join(fake, WEB), 'utf8')).toBe('');
      expect(has(gone, upLocal)).toBe(true);
    }, TIMEOUT);
  }
});

describe('update.sh and an Authelia that started before its files changed (NM159)', () => {
  const restarts = (r: Result): boolean => has(r, 'compose -f docker-compose.remote.yml restart authelia');
  const RESTARTED = 'Authelia started before its settings files last changed - restarting Authelia (this logs everyone out)...';
  beforeEach(() => {
    installed(WEB, data);
    fs.writeFileSync(path.join(clone, 'authelia/configuration.yml'), 'a: 1\n');
    for (const f of ['configuration.yml', 'users_database.yml']) fs.utimesSync(path.join(clone, 'authelia', f), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    set('started', '2026-02-01T00:00:00.123456789Z\n');
  });

  it('files older than its start leave it running', () => {
    const r = bash('update.sh', [], '');
    expect(r.status, r.out).toBe(0);
    expect(has(r, upWeb)).toBe(true);
    expect(restarts(r)).toBe(false);
  }, TIMEOUT);

  it('the run after one whose build failed restarts it for the files that run pulled', () => {
    stub('git', "case \"$*\" in *pull*) echo 'a: 2' > authelia/configuration.yml;; *rev-parse*) echo abc;; esac; exit 0");
    set('build-exit', '1');
    const failed = bash('update.sh', [], '');
    expect(failed.status).not.toBe(0);
    expect(restarts(failed)).toBe(false);
    stub('git', STUBS.git);
    set('build-exit', '0');
    const r = bash('update.sh', [], '');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(RESTARTED);
    expect(restarts(r)).toBe(true);
  }, TIMEOUT);

  it('a change of the accounts alone restarts it', () => {
    fs.utimesSync(usersFile(), new Date('2026-02-01T00:00:01Z'), new Date('2026-02-01T00:00:01Z'));
    expect(restarts(bash('update.sh', [], ''))).toBe(true);
  }, TIMEOUT);

  it('a start time that docker does not give restarts it and says so', () => {
    set('started', '');
    const r = bash('update.sh', [], '');
    expect(r.out).toContain('Docker did not say when Authelia started - restarting Authelia');
    expect(restarts(r)).toBe(true);
  }, TIMEOUT);

  it('the standalone stack has no Authelia to restart', () => {
    saveEnv(`HOST_DATA_DIR=${posix(data)}\nTZ=UTC\n`);
    set('started', '');
    const r = bash('update.sh', [], '');
    expect(r.status, r.out).toBe(0);
    expect(has(r, 'restart authelia')).toBe(false);
  }, TIMEOUT);
});

describe("setup.sh and the admin's and the devs' accounts (S6-2)", () => {
  const parsed = (): unknown => parse(users());
  const both = (admin: string, devs: string, email = 'o@example.com'): unknown => ({
    users: {
      admin: { disabled: false, displayname: 'Administrator', password: HASH + admin, email, groups: ['admins'] },
      devs: { disabled: false, displayname: 'Devs', password: HASH + devs, email, groups: ['devs'] },
    },
  });

  it('a new server asks for both passwords and puts each account in its own group alone', () => {
    const r = setup(yes());
    expect(r.status, r.out).toBe(0);
    expect(hashed()).toEqual(['secret-pw', 'devs-pw']);
    expect(parsed()).toEqual(both('new1', 'new2', 'owner@example.com'));
    expect(has(r, 'restart authelia')).toBe(false);
  }, TIMEOUT);

  it('asks for it in the words of the design, and --help names the switch', () => {
    expect(fs.readFileSync(path.join(clone, 'setup.sh'), 'utf8')).toContain("Set the devs' password (the bot's devs type it, with the user name devs, before they sign in with Discord): ");
    expect(bash('setup.sh', ['--help'], '').out).toContain('--reset-devs-password');
  }, TIMEOUT);

  it('a re-run asks for neither and leaves the file as it is', () => {
    installed(WEB, data);
    const r = setup(KEEP);
    expect(r.status, r.out).toBe(0);
    expect(hashed()).toEqual([]);
    expect(users()).toBe(ACCOUNTS);
    expect(has(r, 'restart authelia')).toBe(false);
  }, TIMEOUT);

  for (const [flag, admin, devs] of [['--reset-password', 'new1', 'olddevs'], ['--reset-devs-password', 'oldadmin', 'new1']]) {
    it(`${flag} asks for one password and keeps the other account's hash`, () => {
      installed(WEB, data);
      const r = setup([...KEEP, ...PW], [flag]);
      expect(r.status, r.out).toBe(0);
      expect(hashed()).toEqual(['secret-pw']);
      expect(parsed()).toEqual(both(admin, devs));
      expect(has(r, 'restart authelia')).toBe(true);
    }, TIMEOUT);
  }

  it("a file without a devs account asks for that password alone and keeps the admin's hash", () => {
    installed(WEB, data);
    fs.writeFileSync(usersFile(), `# by hand\nusers:\n${ADMIN}`);
    const r = setup([...KEEP, ...DEVS_PW]);
    expect(r.status, r.out).toBe(0);
    expect(hashed()).toEqual(['devs-pw']);
    expect(parsed()).toEqual(both('oldadmin', 'new1'));
  }, TIMEOUT);

  it('reads a file written by hand: other quotes, a comment, and a devs account that still has the placeholder', () => {
    installed(WEB, data);
    fs.writeFileSync(usersFile(), `users:\n    "devs":\n        password: '$argon2id$v=19$m=65536,t=3,p=4$REPLACE_WITH_GENERATED_HASH'\n        displayname: Devs\n    'admin':\n        displayname: Me\n        # password: 'x'\n        password: "${HASH}oldadmin"   # mine\n`);
    const r = setup([...KEEP, ...DEVS_PW]);
    expect(r.status, r.out).toBe(0);
    expect(hashed()).toEqual(['devs-pw']);
    expect(parsed()).toEqual(both('oldadmin', 'new1'));
  }, TIMEOUT);

  it('"no" to web pages asks for neither, on a new server and with both switches', () => {
    const before = users();
    const r = setup(no(), ['--reset-password', '--reset-devs-password']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('--reset-devs-password');
    expect(r.out).toContain('change nothing');
    expect(hashed()).toEqual([]);
    expect(users()).toBe(before);
  }, TIMEOUT);

  it('two answers that differ, or an empty one, ask again', () => {
    installed(WEB, data);
    const r = setup([...KEEP, 'one', 'two', '', '', ...DEVS_PW], ['--reset-devs-password']);
    expect(r.status, r.out).toBe(0);
    expect(hashed()).toEqual(['devs-pw']);
  }, TIMEOUT);

  it('a password reaches the hasher as typed, and no argument, variable, file or output holds it', () => {
    const odd = (who: string): string => `  ${who} zq7 "a" 'b' $HOME $(id) \`id\` \\n \\\\ %s * `;
    const [admin, devs] = [odd('admin'), odd('devs')];
    const r = setup([...yes().slice(0, 6), admin, admin, devs, devs]);
    expect(r.status, r.out).toBe(0);
    expect(hashed()).toEqual([admin, devs]);
    expect(r.out).not.toContain('zq7');
    const holding = fs.readdirSync(tmp, { recursive: true, encoding: 'utf8' })
      .filter((f) => !f.startsWith('bin') && fs.statSync(path.join(tmp, f)).isFile() && fs.readFileSync(path.join(tmp, f), 'utf8').includes('zq7'));
    expect(holding).toEqual([path.join('fake', 'hashed')]);
  }, TIMEOUT);

  it('a running Authelia reads the new password also when the stack does not start afterwards', () => {
    installed(WEB, data);
    set('up-exit', '1');
    const r = setup([...KEEP, ...DEVS_PW], ['--reset-devs-password']);
    expect(r.status).not.toBe(0);
    expect(parsed()).toEqual(both('oldadmin', 'new1'));
    expect(has(r, 'restart authelia')).toBe(true);
    expect(r.out).toContain('[ok] Authelia restarted with the new password.');
  }, TIMEOUT);

  it('an Authelia that does not restart is reported, with the command to do it', () => {
    installed(WEB, data);
    set('restart-exit', '1');
    const r = setup([...KEEP, ...DEVS_PW], ['--reset-devs-password']);
    expect(r.out).toContain("so it may still accept the old one. Run: sudo docker compose -f docker-compose.remote.yml restart authelia");
    expect(r.out).not.toContain('Authelia restarted');
  }, TIMEOUT);

  it('a contact email with an apostrophe is written as typed', () => {
    const answers = yes();
    answers[4] = "o'brien@example.com";
    const r = setup(answers);
    expect(r.status, r.out).toBe(0);
    expect(parsed()).toEqual(both('new1', 'new2', "o'brien@example.com"));
  }, TIMEOUT);

  describe('another account in the file', () => {
    const PARTNER = account('partner', 'Partner', `${HASH}partner`, 'admins');

    for (const [what, text, args] of [
      ['a file without devs', `users:\n${ADMIN}${PARTNER}`, []],
      ['--reset-password', `${ACCOUNTS}${PARTNER}`, ['--reset-password']],
      ['one written on one line', `${ACCOUNTS}  "partner": { disabled: false }\n`, ['--reset-devs-password']],
    ] as const) {
      it(`is named before it would be removed; Enter changes nothing, y goes on (${what})`, () => {
        installed(WEB, data);
        fs.writeFileSync(usersFile(), text);
        const kept = setup([...KEEP, ''], [...args]);
        expect(kept.status).not.toBe(0);
        expect(kept.out).toMatch(/^ {6}partner$/m);
        expect(kept.out).not.toMatch(/^ {6}(admin|devs)$/m);
        expect(kept.out).toContain('Nothing was changed.');
        expect(users()).toBe(text);
        expect(hashed()).toEqual([]);
        expect(has(kept, ' up -d')).toBe(false);
        const gone = setup([...KEEP, 'y', ...PW], [...args]);
        expect(gone.status, gone.out).toBe(0);
        expect(Object.keys(parse(users()).users)).toEqual(['admin', 'devs']);
      }, TIMEOUT);
    }

    it('is not asked about when no password changes', () => {
      installed(WEB, data);
      fs.writeFileSync(usersFile(), `${ACCOUNTS}${PARTNER}`);
      const r = setup(KEEP);
      expect(r.status, r.out).toBe(0);
      expect(users()).toBe(`${ACCOUNTS}${PARTNER}`);
    }, TIMEOUT);
  });

  it('a disabled devs account stays disabled when the admin gets a new password, and opens with a new one of its own', () => {
    installed(WEB, data);
    fs.writeFileSync(usersFile(), `users:\n${ADMIN}${DEVS.replace('disabled: false', 'disabled: true  # left')}`);
    const state = (): unknown[] => ['admin', 'devs'].map((n) => parse(users()).users[n].disabled);
    expect(setup([...KEEP, ...PW], ['--reset-password']).status).toBe(0);
    expect(state()).toEqual([false, true]);
    expect(setup([...KEEP, ...PW], ['--reset-devs-password']).status).toBe(0);
    expect(state()).toEqual([false, false]);
  }, TIMEOUT);

  it('a hash that cannot be made, or a file that cannot be written, leaves both accounts as they were', () => {
    installed(WEB, data);
    set('no-hash', '');
    const unhashed = setup([...KEEP, ...DEVS_PW], ['--reset-devs-password']);
    expect(unhashed.status).not.toBe(0);
    expect(users()).toBe(ACCOUNTS);
    fs.rmSync(path.join(fake, 'no-hash'));
    stub('mv', 'exit 1');
    const unwritten = setup([...KEEP, ...DEVS_PW], ['--reset-devs-password']);
    expect(unwritten.status).not.toBe(0);
    expect(unwritten.out).toContain('Could not write authelia/users_database.yml, so both passwords stay as they were.');
    expect(users()).toBe(ACCOUNTS);
    expect(fs.readdirSync(path.join(clone, 'authelia/secrets')).sort()).toEqual(['JWT_SECRET', 'SESSION_SECRET', 'STORAGE_ENCRYPTION_KEY']);
  }, TIMEOUT);
});

describe('setup.sh with a domain: the DNS check', () => {
  const answers = (): string[] => ['y', posix(data), '2', 'example.com', '', 'owner@example.com', '', ...PW, ...DEVS_PW];
  const LOGIN = 'auth.dbot.example.com 203.0.113.10 STREAM\n';

  it('a server that only the login name reaches gets the record the dev sites need', () => {
    set('dns', LOGIN);
    const r = setup(answers());
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('[ok] auth.dbot.example.com resolves to 203.0.113.10.');
    expect(r.out).toMatch(/\[!\] Could not confirm check\.dev\.dbot\.example\.com -> 203\.0\.113\.10 \(got 'nothing'\).*\*\.dev\.dbot\.example\.com/);
    expect(r.out).not.toContain('no other records');
  }, TIMEOUT);

  it('says nothing more when a name two levels down resolves too', () => {
    set('dns', `${LOGIN}check.dev.dbot.example.com 203.0.113.10 STREAM\n`);
    const r = setup(answers());
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('[ok] check.dev.dbot.example.com resolves to 203.0.113.10.');
    expect(r.out).not.toContain('Could not confirm');
  }, TIMEOUT);

  const ONE_RECORD = '    - One DNS A record covers the login page and every bot: *.dbot.example.com -> this server. No apex *. record.\n';
  const SECOND_RECORD = "    - If only check.dev.dbot.example.com keeps failing, the bots' dev sites need a second A record: *.dev.dbot.example.com -> this server.\n";
  const RECONFIGURE = '    - Reconfigure any time';

  it('the closing reminder names one record when one is enough', () => {
    set('dns', `${LOGIN}check.dev.dbot.example.com 203.0.113.10 STREAM\n`);
    const r = setup(answers());
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(ONE_RECORD + RECONFIGURE);
    expect(r.out).not.toContain('second A record');
  }, TIMEOUT);

  it('the closing reminder names both records after the run asked for the second', () => {
    set('dns', LOGIN);
    const r = setup(answers());
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(ONE_RECORD + SECOND_RECORD + RECONFIGURE);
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
    expect(users()).toBe(ACCOUNTS);
    expect(envFile()).toBe(before);
    expect(r.calls.some((c) => c.startsWith('ufw'))).toBe(false);
    set('lane', '');
    expect(setup(['', '', '', '', '', '', ...PW], ['--reset-password']).status).toBe(0);
    expect(users()).toContain(`${HASH}new`);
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

  it("names the devs' password and its switch", () => {
    expect(readme).toContain("**devs' password**");
    expect(readme).toContain('--reset-devs-password');
  });

  it('says that the first question can leave the web pages out', () => {
    expect(readme).toContain('Should this server have web pages for its bots?');
  });
});
