import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as imageCheck from '../../src/manager/imageCheck';

// The check's command text and the image's start command run in a made-up /app folder; update.sh and setup.sh run whole
// in a made-up clone with a fake docker on PATH. The Nth check of the image answers with line N of $FAKE/verdicts:
// whole, damaged, or down (docker fails with a reason of its own); $FAKE/checks holds each check's whole call. The Nth build exits with line N of $FAKE/builds.
// `compose config` prints $FAKE/config and exits with $FAKE/config-exit. $FAKE/env is the environment of the manager's container.

const root = path.resolve(__dirname, '../..');
const TIMEOUT = 120_000;
const FAKE_DOCKER = `echo "docker $*" | head -n1 >> "$FAKE/log"
nth() { n=$(( $(cat "$FAKE/$1-n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAKE/$1-n"; sed -n "\${n}p" "$FAKE/$1"; }
case "$1" in
compose)
  [ "$2" = version ] && exit 0
  case " $* " in
  *" build "*) echo "commit $BUILD_COMMIT" >> "$FAKE/log"; code=$(nth builds); exit "\${code:-0}";;
  *" --images "*) [ -e "$FAKE/no-name" ] && exit 1; echo manager-image;;
  *" config ") cat "$FAKE/config"; exit "$(cat "$FAKE/config-exit")";;
  *" rm "*) : > "$FAKE/discordbotmanager-remote";;
  esac;;
ps) if [ "$2" = -a ]; then cat "$FAKE/\${4##*=}" 2>/dev/null; else cat "$FAKE/running"; fi;;
inspect) cat "$FAKE/env";;
run)
  printf '%s\\0' "$@" >> "$FAKE/checks"
  case "$(nth verdicts)" in
  whole) echo whole;;
  damaged) echo damaged; exit 1;;
  odd) echo whole; exit 1;;
  *) echo 'docker: Cannot connect to the Docker daemon.' >&2; exit 125;;
  esac;;
esac
exit 0`;
const STUBS: Record<string, string> = {
  docker: FAKE_DOCKER,
  git: 'case "$*" in *rev-parse*) echo abc;; esac; exit 0',
  sudo: 'exec env "$@"', id: 'echo 0', sleep: 'exit 0', chown: 'exit 0', sysctl: 'echo 1', timedatectl: 'echo UTC', ss: 'exit 0', curl: 'exit 1',
  ufw: 'echo "Status: active"',
};

let tmp: string;
let fake: string;
let bin: string;
let clone: string;
const posix = (p: string): string => (process.platform === 'win32' ? `/${p[0].toLowerCase()}${p.slice(2).replace(/\\/g, '/')}` : p);
const stub = (name: string, body: string): void => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nm234-'));
  [fake, bin, clone] = ['fake', 'bin', 'clone'].map((d) => path.join(tmp, d));
  for (const d of [fake, bin, clone]) fs.mkdirSync(d);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const plain = (out: string): string => out.replace(/\x1b\[\d+m/g, ''); // eslint-disable-line no-control-regex

function shellEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE: fake.replace(/\\/g, '/'), PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter) };
  for (const k of ['HOST_DATA_DIR', 'DOCKER_HOST', 'TZ', 'BUILD_COMMIT', 'AUTHELIA_HOST']) delete env[k];
  return { ...env, ...extra };
}

function sh(args: string[], cwd: string) {
  const r = spawnSync('sh', args, { cwd, env: shellEnv(), encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, out: plain(`${r.stdout}${r.stderr}`) };
}

// Both streams go to one file, so out has the lines in the order they were printed.
function runScript(file: string, input = '', extra: Record<string, string> = {}) {
  const r = spawnSync('sh', ['-c', `exec bash ${file} > "$FAKE/out" 2>&1`], { cwd: clone, env: shellEnv(extra), input });
  return { status: r.status, out: plain(fs.readFileSync(path.join(fake, 'out'), 'utf8')) };
}

const shellValue = (name: string): string => sh(['-c', `. ./image-check.sh; printf '%s' "$${name}"`], root).stdout;

const UNTOUCHED = 'Nothing was recreated or started, so this run changed nothing about a manager that was running.';
const NOT_STARTED = 'The manager was not started.';

describe('NM234 the check of an image', () => {
  it('image-check.sh and the self-update hold the same check and the same sentences', () => {
    const own = imageCheck as unknown as Record<string, string>;
    const shared = Object.keys(own).filter((name) => name.startsWith('IMAGE_'));
    for (const name of shared) {
      expect(own[name], name).not.toBe('');
      expect(shellValue(name), name).toBe(own[name]);
    }
    // The self-update builds its image itself and never installs the first manager, so it has no use for these.
    const names = [...fs.readFileSync(path.join(root, 'image-check.sh'), 'utf8').matchAll(/^(IMAGE_\w+)=/gm)].map((m) => m[1]);
    expect(names.filter((name) => !shared.includes(name)).sort()).toEqual(['IMAGE_DATA_DIR', 'IMAGE_IN_USE', 'IMAGE_NOT_STARTED', 'IMAGE_PULLED']);
    expect(NOT_STARTED).not.toBe('');
    expect(shellValue('IMAGE_NOT_STARTED')).toBe(imageCheck.IMAGE_KEPT.replace(UNTOUCHED, NOT_STARTED));
  }, TIMEOUT);

  function app(files: Record<string, string>): string {
    const dir = path.join(tmp, 'app');
    const whole = {
      'dist/index.js': 'console.log(1);\n', 'dist/cli/dbm.js': 'x();\n', 'dist/index.d.ts': '', 'dist/page.css': '',
      'node_modules/a/package.json': '{}', 'node_modules/@b/c/package.json': '{}', 'node_modules/a/empty.js': '',
    };
    for (const [name, text] of Object.entries({ ...whole, ...files })) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    return dir;
  }

  const verdict = (dir: string) => {
    const r = sh(['-c', imageCheck.IMAGE_CHECK], dir);
    return imageCheck.imageVerdict({ status: r.status ?? -1, stdout: r.stdout });
  };

  it.each([
    ['everything whole', {}, 'whole'],
    ['an empty index.js', { 'dist/index.js': '' }, 'damaged'],
    ['another empty .js under dist', { 'dist/cli/dbm.js': '' }, 'damaged'],
    ['an empty package.json under node_modules', { 'node_modules/@b/c/package.json': '' }, 'damaged'],
    ['an index.js that was cut in the middle', { 'dist/index.js': 'function a() {\n' }, 'damaged'],
  ])('%s', (_what, files, expected) => {
    expect(verdict(app(files as Record<string, string>))).toBe(expected);
  }, TIMEOUT);

  it('a missing index.js is damaged, also when node does not run', () => {
    const dir = app({});
    fs.rmSync(path.join(dir, 'dist/index.js'));
    expect(verdict(dir)).toBe('damaged');
    stub('node', 'exit 137');
    expect(verdict(dir)).toBe('damaged');
  }, TIMEOUT);

  it('a folder that cannot be searched, or a node that does not run, gives no verdict', () => {
    const dir = app({});
    fs.renameSync(path.join(dir, 'node_modules'), path.join(dir, 'gone'));
    expect(verdict(dir)).toBeNull();
    fs.renameSync(path.join(dir, 'gone'), path.join(dir, 'node_modules'));
    stub('node', 'exit 137');
    expect(verdict(dir)).toBeNull();
  }, TIMEOUT);
});

// What `docker compose config` prints: a build section of another service, and a "build:" inside a value, are not the manager's.
const composeConfig = (manager: string): string => `name: dbm
services:
  before:
    build:
      context: /srv/dbm
  discordbotmanagerapp:
    command: null
${manager}    environment:
      NOTE: |-
        a text of two lines

        build: no
    labels:
      build: "no"
  caddy:
    build:
      context: /srv/dbm
networks:
  discordbotmanagerapp:
    build: x
`;
const BUILT = composeConfig('    build:\n      context: /srv/dbm\n      dockerfile: Dockerfile\n');
const PINNED = composeConfig('    image: manager-image\n');

const CHECK = 'docker run --rm --network none --entrypoint sh manager-image -c bad() { echo damaged; exit 1; }';

const STACK_LEFT = 'The present stack was left as it is.';
const PREPARING = 'Preparing the new stack. The present one is not touched until the new one is ready.';
const PREPARING_IMAGE = "Preparing the manager's image (a build can take a few minutes) ...";

interface Script { file: string; line: string; kept: string; keptUnchecked: string; compose: string; up: string; stage: () => void; run: () => ReturnType<typeof runScript> }
const scripts: Script[] = [
  {
    file: 'update.sh', line: PREPARING_IMAGE, kept: UNTOUCHED, keptUnchecked: UNTOUCHED, compose: 'docker-compose.standalone.yml', up: 'docker compose -f docker-compose.standalone.yml up -d',
    stage: () => fs.writeFileSync(path.join(clone, '.env'), 'HOST_DATA_DIR=/srv/data\n'),
    run: () => runScript('update.sh'),
  },
  {
    file: 'setup.sh (from the web stack to the standalone one)', line: PREPARING, kept: UNTOUCHED, keptUnchecked: STACK_LEFT, compose: 'docker-compose.standalone.yml', up: 'docker compose -f docker-compose.standalone.yml up -d',
    stage: () => {
      fs.mkdirSync(path.join(clone, 'data'));
      fs.writeFileSync(path.join(clone, '.env'), `HOST_DATA_DIR=${posix(path.join(clone, 'data'))}\nAUTHELIA_HOST=auth.x\n`);
      fs.writeFileSync(path.join(fake, 'discordbotmanager-remote'), 'caddy\n');
    },
    run: () => runScript('setup.sh', 'n\n\n'),
  },
  {
    file: 'setup.sh (again, with the same answers)', line: PREPARING_IMAGE, kept: UNTOUCHED, keptUnchecked: STACK_LEFT, compose: 'docker-compose.standalone.yml', up: 'docker compose -f docker-compose.standalone.yml up -d',
    stage: () => {
      fs.mkdirSync(path.join(clone, 'data'));
      fs.writeFileSync(path.join(clone, '.env'), `HOST_DATA_DIR=${posix(path.join(clone, 'data'))}\n`);
      fs.writeFileSync(path.join(fake, 'discordbotmanager-standalone'), 'discordbotmanagerapp\n');
    },
    run: () => runScript('setup.sh', '\n\n'),
  },
  {
    file: 'setup.sh (a first install)', line: PREPARING_IMAGE, kept: NOT_STARTED, keptUnchecked: NOT_STARTED, compose: 'docker-compose.standalone.yml', up: 'docker compose -f docker-compose.standalone.yml up -d',
    stage: () => {},
    run: () => runScript('setup.sh', `n\n${posix(path.join(clone, 'data'))}\n`),
  },
];

function stage(s: Script): void {
  for (const [name, body] of Object.entries(STUBS)) stub(name, body);
  for (const f of ['docker-compose.remote.yml', 'docker-compose.standalone.yml', 'image-check.sh', 'update.sh']) fs.copyFileSync(path.join(root, f), path.join(clone, f));
  const setup = fs.readFileSync(path.join(root, 'setup.sh'), 'utf8');
  expect(setup.split('[ -S /var/run/docker.sock ]')).toHaveLength(2);
  fs.writeFileSync(path.join(clone, 'setup.sh'), setup.replace('[ -S /var/run/docker.sock ]', 'true'));
  for (const f of ['log', 'running', 'verdicts', 'builds', 'env']) fs.writeFileSync(path.join(fake, f), '');
  fs.writeFileSync(path.join(fake, 'config'), BUILT);
  fs.writeFileSync(path.join(fake, 'config-exit'), '0');
  s.stage();
}

function answers(verdicts: string[], builds: number[] = []): void {
  fs.writeFileSync(path.join(fake, 'verdicts'), verdicts.join('\n') + '\n');
  fs.writeFileSync(path.join(fake, 'builds'), builds.join('\n') + '\n');
}

for (const s of scripts) {
  describe(`NM234 ${s.file} checks the image it built before it recreates anything`, () => {
    beforeEach(() => stage(s));

    const run = (verdicts: string[], builds: number[] = []) => {
      answers(verdicts, builds);
      const r = s.run();
      const log = fs.readFileSync(path.join(fake, 'log'), 'utf8').split('\n').filter(Boolean);
      expect(r.out.split(`==> ${s.line}\n`), r.out).toHaveLength(2);
      const changes = log.filter((c) => /^docker (run|rm|stop|compose .* (build|up|rm|restart|stop|down))( |$)|^commit /.test(c));
      return { ...r, changes };
    };
    // Up to the first step that changes the stack.
    const BUILD = [`docker compose -f ${s.compose} build`, 'commit abc'];
    const AGAIN = [`docker compose -f ${s.compose} build --no-cache`, 'commit abc'];
    const untouched = (r: ReturnType<typeof run>, steps: string[], kept = s.kept) => {
      expect(r.status, r.out).toBe(1);
      expect(r.changes).toEqual(steps);
      expect(r.out).toContain(kept);
      if (s.kept === NOT_STARTED) expect(r.out).not.toMatch(/running manager|present stack|recreated/);
    };

    const inOrder = (out: string, ...sentences: string[]) => {
      const at = sentences.map((sentence) => out.indexOf(sentence));
      expect(at, out).not.toContain(-1);
      expect(at, out).toEqual([...at].sort((a, b) => a - b));
    };

    it('a whole image: one build, one check, then the start, and no word of the check', () => {
      const r = run(['whole']);
      expect(r.status, r.out).toBe(0);
      expect(r.changes.slice(0, 3), r.out).toEqual([...BUILD, CHECK]);
      expect(r.changes.filter((c) => c.includes(' build'))).toHaveLength(1);
      expect(r.changes).toContain(s.up);
      expect(r.out).not.toMatch(/cache|damaged|whole/);
    }, TIMEOUT);

    it('each check hands docker the text of IMAGE_CHECK, whole', () => {
      run(['damaged', 'whole']);
      const check = imageCheck.imageCheckArgs('manager-image');
      expect(fs.readFileSync(path.join(fake, 'checks'), 'utf8').split('\0').slice(0, -1)).toEqual([...check, ...check]);
    }, TIMEOUT);

    it('a damaged image is built once more without the cache, checked again and started', () => {
      const r = run(['damaged', 'whole']);
      expect(r.status, r.out).toBe(0);
      expect(r.changes.slice(0, 6), r.out).toEqual([...BUILD, CHECK, ...AGAIN, CHECK]);
      expect(r.changes).toContain(s.up);
      expect(r.out.split(imageCheck.IMAGE_DAMAGED)).toHaveLength(2);
      expect(r.out).not.toContain(s.kept);
    }, TIMEOUT);

    it('two damaged images stop it before anything is recreated', () => {
      const r = run(['damaged', 'damaged', 'whole']);
      untouched(r, [...BUILD, CHECK, ...AGAIN, CHECK]);
      inOrder(r.out, imageCheck.IMAGE_DAMAGED, `${imageCheck.IMAGE_STILL_DAMAGED} ${s.kept}`);
    }, TIMEOUT);

    it('a build without the cache that fails stops it, and is not told as done', () => {
      const r = run(['damaged', 'whole'], [0, 1]);
      untouched(r, [...BUILD, CHECK, ...AGAIN]);
      inOrder(r.out, imageCheck.IMAGE_DAMAGED, `${imageCheck.IMAGE_REBUILD_FAILED} ${s.kept}`);
      expect(r.out).not.toContain(imageCheck.IMAGE_STILL_DAMAGED);
    }, TIMEOUT);

    for (const answer of ['down', 'odd']) {
      it(`a check that gives no verdict (${answer}) stops it and does not call the image damaged`, () => {
        const r = run([answer, 'whole']);
        untouched(r, [...BUILD, CHECK]);
        expect(r.out).toContain(`${imageCheck.IMAGE_UNCHECKED} ${s.kept}`);
        expect(r.out).not.toContain('holds empty');
        if (answer === 'down') expect(r.out).toContain('Cannot connect to the Docker daemon.');
      }, TIMEOUT);
    }

    it('a second check that gives no verdict stops it too', () => {
      const r = run(['damaged', 'down']);
      untouched(r, [...BUILD, CHECK, ...AGAIN, CHECK]);
      inOrder(r.out, imageCheck.IMAGE_DAMAGED, `${imageCheck.IMAGE_UNCHECKED} ${s.kept}`);
      expect(r.out).not.toContain(imageCheck.IMAGE_STILL_DAMAGED);
    }, TIMEOUT);

    it('an image whose name compose does not give is not taken as whole', () => {
      fs.writeFileSync(path.join(fake, 'no-name'), '');
      const r = run(['whole']);
      untouched(r, BUILD);
      expect(r.out).toContain(`${imageCheck.IMAGE_UNCHECKED} ${s.kept}`);
    }, TIMEOUT);

    it('a pinned image that is damaged is not called just built and gets no second build', () => {
      fs.writeFileSync(path.join(fake, 'config'), PINNED);
      const r = run(['damaged', 'whole']);
      untouched(r, [...BUILD, CHECK]);
      expect(r.out).toContain(`${shellValue('IMAGE_PULLED')}\n  docker image rm manager-image\n  docker pull manager-image\n${shellValue('IMAGE_IN_USE')}\n${s.kept}`);
      expect(shellValue('IMAGE_IN_USE')).toContain('remove that container first');
      expect(r.out).not.toMatch(/just built|without the cache/);
    }, TIMEOUT);

    it.each(['down', 'odd'])('a check of a pinned image that gives no verdict (%s) stops it and speaks of no build', (answer) => {
      fs.writeFileSync(path.join(fake, 'config'), PINNED);
      const r = run([answer, 'whole']);
      untouched(r, [...BUILD, CHECK]);
      expect(r.out).toContain(`${imageCheck.IMAGE_UNCHECKED} ${s.kept}`);
      expect(r.out).not.toMatch(/built|building|holds empty|docker pull/i);
    }, TIMEOUT);

    it('a pinned image that is whole goes on like a built one', () => {
      fs.writeFileSync(path.join(fake, 'config'), PINNED);
      const r = run(['whole']);
      expect(r.status, r.out).toBe(0);
      expect(r.changes.slice(0, 3), r.out).toEqual([...BUILD, CHECK]);
      expect(r.changes).toContain(s.up);
      expect(r.out).not.toMatch(/cache|damaged|whole|pulled|built|building/i);
    }, TIMEOUT);

    it.each([
      ['prints nothing', '', '0'],
      ['does not name the service', 'services:\n  caddy:\n    build:\n      context: /x\n', '0'],
      ['fails', BUILT, '1'],
    ])('a compose that does not say whether the image is built here (it %s) stops it', (_what, config, code) => {
      fs.writeFileSync(path.join(fake, 'config'), config);
      fs.writeFileSync(path.join(fake, 'config-exit'), code);
      const r = run(['whole']);
      untouched(r, BUILD);
      expect(r.out).toContain(`${imageCheck.IMAGE_UNCHECKED} ${s.kept}`);
      expect(r.out).not.toMatch(/just built|holds empty/);
    }, TIMEOUT);

    it.each(['missing', 'empty'])('a check file that is %s stops it', (how) => {
      if (how === 'empty') fs.writeFileSync(path.join(clone, 'image-check.sh'), '');
      else fs.rmSync(path.join(clone, 'image-check.sh'));
      const r = run(['whole']);
      untouched(r, BUILD, s.keptUnchecked);
      expect(r.out).toContain('image-check.sh is missing or damaged, so the manager\'s image was not checked.');
    }, TIMEOUT);
  });
}

describe("NM234 update.sh and the data folder that only the manager's container names", () => {
  const FOLDER = '/srv/dbm/data';
  const OTHER = "/srv/the owner's bots/their  data";
  beforeEach(() => {
    stage(scripts[0]);
    fs.rmSync(path.join(clone, '.env'));
    fs.writeFileSync(path.join(fake, 'config'), PINNED);
    fs.writeFileSync(path.join(fake, 'env'), `PATH=/bin\nHOST_DATA_DIR=${FOLDER}\nTZ=UTC\n`);
  });
  const PULLED = () => `${shellValue('IMAGE_PULLED')}\n  docker image rm manager-image\n  docker pull manager-image\n${shellValue('IMAGE_IN_USE')}\n`;
  const DATA_DIR = "This run read the stack's data folder from the manager's container. If you remove that container, run this script again with that folder:";
  const silent = (r: ReturnType<typeof runScript>, kept: string) => {
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(kept);
    expect(r.out).not.toMatch(/read the stack's data folder|sudo HOST_DATA_DIR/);
  };

  it.each([
    ['a plain folder', FOLDER, `sudo HOST_DATA_DIR='${FOLDER}' ./update.sh`],
    ['a folder with spaces and a single quote', OTHER, String.raw`sudo HOST_DATA_DIR='/srv/the owner'\''s bots/their  data' ./update.sh`],
  ])('a damaged ready image: the command that gives the folder again (%s), and pasted it gives that folder', (_what, folder, command) => {
    fs.writeFileSync(path.join(fake, 'env'), `PATH=/bin\nHOST_DATA_DIR=${folder}\nTZ=UTC\n`);
    answers(['damaged', 'whole']);
    const r = runScript('update.sh');
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${PULLED()}${DATA_DIR}\n  ${command}\n${imageCheck.IMAGE_KEPT}\n`);
    fs.writeFileSync(path.join(clone, 'update.sh'), '#!/bin/sh\nprintf "[%s]" "$HOST_DATA_DIR"\n', { mode: 0o755 });
    expect(sh(['-c', command], clone).out).toBe(`[${folder}]`);
  }, TIMEOUT);

  it.each([
    ['from the shell', '', { HOST_DATA_DIR: FOLDER }],
    ['in .env', `HOST_DATA_DIR=${FOLDER}\n`, {}],
    ['the remote compose file', 'AUTHELIA_HOST=auth.x\n', {}],
  ])('a damaged ready image and the folder not read from the container (%s): no such command', (what, dotEnv, extra) => {
    if (dotEnv) fs.writeFileSync(path.join(clone, '.env'), dotEnv);
    answers(['damaged', 'whole']);
    const r = runScript('update.sh', '', extra as Record<string, string>);
    silent(r, `${PULLED()}${imageCheck.IMAGE_KEPT}\n`);
    expect(r.out).toContain(`Updating via docker-compose.${what === 'the remote compose file' ? 'remote' : 'standalone'}.yml`);
  }, TIMEOUT);

  it.each([
    ['an image built here that stays damaged', BUILT, ['damaged', 'damaged'], imageCheck.IMAGE_STILL_DAMAGED],
    ['an image built here without a verdict', BUILT, ['down'], imageCheck.IMAGE_UNCHECKED],
    ['a ready image without a verdict', PINNED, ['down'], imageCheck.IMAGE_UNCHECKED],
  ])('the folder read from the container and another stop (%s): no such command', (_what, config, verdicts, sentence) => {
    fs.writeFileSync(path.join(fake, 'config'), config);
    answers(verdicts);
    silent(runScript('update.sh'), `${sentence} ${imageCheck.IMAGE_KEPT}\n`);
  }, TIMEOUT);
});

describe('NM234 setup.sh says what it prepares', () => {
  it.each([
    ['the other stack is installed and runs', 1, 'discordbotmanager-remote', PREPARING, PREPARING_IMAGE],
    ['the other stack is installed and stopped', 1, '', PREPARING, PREPARING_IMAGE],
    ['a re-run with the same answers while the stack runs', 2, 'discordbotmanager-standalone', PREPARING_IMAGE, PREPARING],
    ['a re-run over a stopped stack', 2, '', PREPARING_IMAGE, PREPARING],
    ['a first install', 3, '', PREPARING_IMAGE, PREPARING],
  ])('%s', (_what, script, runs, said, notSaid) => {
    stage(scripts[script]);
    if (runs) fs.copyFileSync(path.join(fake, runs), path.join(fake, 'running'));
    fs.writeFileSync(path.join(fake, 'builds'), '1\n');
    const r = scripts[script].run();
    expect(r.out).toContain(`==> ${said}\n`);
    expect(r.out).not.toContain(notSaid);
    expect(r.out).not.toContain('keeps running');
    expect(r.out).toContain('docker compose build failed.');
  }, TIMEOUT);
});

describe("NM234 the image's own start", () => {
  function start(index: string | null) {
    const lines = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8').split('\n');
    const stage = lines.slice(lines.map((l) => /^FROM\s/.test(l)).lastIndexOf(true) + 1);
    expect(stage.filter((l) => l.startsWith('WORKDIR '))).toEqual(['WORKDIR /app']);
    const cmds = stage.filter((l) => l.startsWith('CMD '));
    expect(cmds).toHaveLength(1);
    const [program, ...args] = JSON.parse(cmds[0].slice(4)) as string[];
    expect(program).toBe('sh');
    fs.writeFileSync(path.join(fake, 'log'), '');
    for (const name of ['npm', 'node']) stub(name, `echo "${name} $*" >> "$FAKE/log"; exit 7`);
    fs.mkdirSync(path.join(tmp, 'app/dist'), { recursive: true });
    if (index !== null) fs.writeFileSync(path.join(tmp, 'app/dist/index.js'), index);
    const r = sh(args, path.join(tmp, 'app'));
    return { ...r, started: fs.readFileSync(path.join(fake, 'log'), 'utf8') };
  }

  it.each([['an empty', ''], ['a missing', null]])('%s index.js: one [Init] line, an exit code that is not 0, and node is not started', (_what, index) => {
    const r = start(index);
    expect(r.status).toBe(1);
    expect(r.started).toBe('');
    expect(r.out.trimEnd().split('\n')).toHaveLength(1);
    expect(r.out.trimEnd()).toBe("[Init] The manager's files in this image are missing or empty: the image is damaged, which a hard stop of the machine while the image was built or pulled can do. Run ./update.sh (on Windows ./update.ps1) in the manager's folder on the host: it builds a whole image, or says how to replace one that was pulled.");
  }, TIMEOUT);

  it('a whole index.js: npm start as before, whose exit code is kept, and no line', () => {
    const r = start('x();\n');
    expect(r.started).toBe('npm start\n');
    expect(r.status).toBe(7);
    expect(r.out).toBe('');
    expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.start).toBe('node dist/index.js');
  }, TIMEOUT);
});
