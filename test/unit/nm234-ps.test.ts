import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as imageCheck from '../../src/manager/imageCheck';

// update.ps1 runs whole in a made-up clone. docker.exe is a copy of node that a preloaded script turns into a fake
// docker: a .cmd would not receive the check's line breaks. Each call is one JSON line of $FAKE/log. The Nth check of
// the image answers with line N of $FAKE/verdicts, and the Nth build exits with line N of $FAKE/builds.
// `compose config --format json` prints $FAKE/config and exits with $FAKE/config-exit.
// $FAKE/env is the environment of the manager's container.
const FAKE_DOCKER = `
const fs = require('fs');
const path = require('path');
const F = process.env.FAKE;
if (path.basename(process.execPath).toLowerCase() === 'docker.exe') {
  const a = [path.basename(process.argv[1]), ...process.argv.slice(2)];
  const nth = (name) => {
    const seen = path.join(F, name + '-n');
    const n = fs.existsSync(seen) ? Number(fs.readFileSync(seen, 'utf8')) : 0;
    fs.writeFileSync(seen, String(n + 1));
    return fs.readFileSync(path.join(F, name), 'utf8').split(' ')[n];
  };
  fs.appendFileSync(path.join(F, 'log'), JSON.stringify(a) + '\\n');
  if (a.includes('build')) {
    fs.appendFileSync(path.join(F, 'log'), JSON.stringify(['commit', process.env.BUILD_COMMIT]) + '\\n');
    process.exit(Number(nth('builds')) || 0);
  }
  if (a.includes('--images')) {
    if (fs.existsSync(path.join(F, 'no-name'))) process.exit(1);
    fs.writeSync(1, 'manager-image\\n');
  }
  if (a[a.length - 1] === 'json') {
    fs.writeSync(1, fs.readFileSync(path.join(F, 'config'), 'utf8'));
    process.exit(Number(fs.readFileSync(path.join(F, 'config-exit'), 'utf8')));
  }
  if (a[0] === 'inspect') fs.writeSync(1, fs.readFileSync(path.join(F, 'env'), 'utf8'));
  if (a[0] === 'run') {
    const verdict = nth('verdicts');
    if (verdict === 'down') { fs.writeSync(2, 'docker: Cannot connect to the Docker daemon.\\n'); process.exit(125); }
    fs.writeSync(1, (verdict === 'odd' ? 'whole' : verdict) + '\\n');
    process.exit(verdict === 'whole' ? 0 : 1);
  }
  process.exit(0);
}
`;

const composeConfig = (manager: object): string => JSON.stringify({
  name: 'dbm', services: { caddy: { build: { context: '/srv/dbm' } }, discordbotmanagerapp: { environment: { NOTE: 'build' }, ...manager } },
}, null, 2);
const BUILT = composeConfig({ build: { context: '/srv/dbm', dockerfile: 'Dockerfile' } });
const PINNED = composeConfig({ image: 'manager-image' });

const root = path.resolve(__dirname, '../..');
const TIMEOUT = 120_000;
const hasPowershell = process.platform === 'win32'
  && spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { encoding: 'utf-8' }).status === 0;

describe.skipIf(!hasPowershell)('NM234 update.ps1 checks the image it built before it recreates anything', () => {
  let bin: string;
  let tmp: string;
  let fake: string;

  beforeAll(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'nm234-bin-'));
    fs.copyFileSync(process.execPath, path.join(bin, 'docker.exe'));
    fs.writeFileSync(path.join(bin, 'fake-docker.cjs'), FAKE_DOCKER);
    fs.writeFileSync(path.join(bin, 'git.cmd'), '@echo abc\r\n@exit /b 0\r\n');
  }, TIMEOUT);
  afterAll(() => { fs.rmSync(bin, { recursive: true, force: true }); });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nm234-ps-'));
    fake = path.join(tmp, 'fake');
    fs.mkdirSync(fake);
    for (const f of ['update.ps1', 'image-check.sh', 'docker-compose.standalone.yml']) fs.copyFileSync(path.join(root, f), path.join(tmp, f));
    fs.writeFileSync(path.join(fake, 'log'), '');
    fs.writeFileSync(path.join(fake, 'config'), BUILT);
    fs.writeFileSync(path.join(fake, 'config-exit'), '0');
    fs.writeFileSync(path.join(fake, 'env'), '');
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const compose = (...args: string[]): string[] => ['compose', '-f', 'docker-compose.standalone.yml', ...args];
  const BUILD = [compose('build'), ['commit', 'abc']];
  const AGAIN = [compose('build', '--no-cache'), ['commit', 'abc']];
  const CHECK = imageCheck.imageCheckArgs('manager-image');
  const UP = compose('up', '-d');

  // Both streams go to one file, so text has the lines in the order they were printed.
  function powershell(args: string[], dataDir: string | null) {
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    const env: NodeJS.ProcessEnv = {
      ...process.env, FAKE: fake, [pathKey]: bin + path.delimiter + (process.env[pathKey] || ''),
      NODE_OPTIONS: `--require "${path.join(bin, 'fake-docker.cjs').replace(/\\/g, '/')}"`,
    };
    delete env.BUILD_COMMIT;
    delete env.HOST_DATA_DIR;
    if (dataDir !== null) env.HOST_DATA_DIR = dataDir;
    const file = path.join(fake, 'out');
    fs.writeFileSync(file, '');
    const fd = fs.openSync(file, 'a');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { cwd: tmp, env, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    return { status: r.status, text: fs.readFileSync(file, 'utf8') };
  }
  function run(verdicts: string[], builds: number[] = [], dataDir: string | null = 'C:/dbm/data') {
    fs.writeFileSync(path.join(fake, 'verdicts'), verdicts.join(' '));
    fs.writeFileSync(path.join(fake, 'builds'), builds.join(' '));
    const r = powershell(['-File', path.join(tmp, 'update.ps1')], dataDir);
    const log = fs.readFileSync(path.join(fake, 'log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
    const steps = log.filter((c) => ['run', 'commit', 'rm', 'stop'].includes(c[0]) || ['build', 'up', 'rm', 'restart', 'stop', 'down'].includes(c[3]));
    // The console breaks a long error into lines.
    return { ...r, steps, out: r.text.replace(/\s+/g, '') };
  }
  const says = (r: ReturnType<typeof run>, text: string): boolean => r.out.includes(text.replace(/\s+/g, ''));
  const inOrder = (r: ReturnType<typeof run>, ...texts: string[]): void => {
    const at = texts.map((text) => r.out.indexOf(text.replace(/\s+/g, '')));
    expect(at, r.out).not.toContain(-1);
    expect(at, r.out).toEqual([...at].sort((a, b) => a - b));
  };
  const LINE = "==> Preparing the manager's image (a build can take a few minutes) ...";
  function stopped(r: ReturnType<typeof run>, steps: string[][], sentence: string): void {
    expect(says(r, LINE), r.out).toBe(true);
    expect(r.status, r.out).toBe(1);
    expect(r.steps).toEqual(steps);
    expect(says(r, sentence), r.out).toBe(true);
    expect(says(r, 'Nothing was recreated or started, so this run changed nothing about a manager that was running.'), r.out).toBe(true);
  }

  it('a whole image: one build, one check with the text of the other places, then the start', () => {
    const r = run(['whole']);
    expect(r.status, r.out).toBe(0);
    expect(r.steps).toEqual([...BUILD, CHECK, UP]);
    expect(says(r, LINE), r.out).toBe(true);
    expect(r.out).not.toMatch(/cache|damaged|whole/);
  }, TIMEOUT);

  it('a damaged image is built once more without the cache, checked again and started', () => {
    const r = run(['damaged', 'whole']);
    expect(r.status, r.out).toBe(0);
    expect(r.steps).toEqual([...BUILD, CHECK, ...AGAIN, CHECK, UP]);
    expect(says(r, LINE), r.out).toBe(true);
    expect(says(r, `==> ${imageCheck.IMAGE_DAMAGED}`), r.out).toBe(true);
  }, TIMEOUT);

  it('two damaged images stop it', () => {
    const r = run(['damaged', 'damaged', 'whole']);
    stopped(r, [...BUILD, CHECK, ...AGAIN, CHECK], `${imageCheck.IMAGE_STILL_DAMAGED} ${imageCheck.IMAGE_KEPT}`);
    inOrder(r, LINE, imageCheck.IMAGE_DAMAGED, imageCheck.IMAGE_STILL_DAMAGED);
  }, TIMEOUT);

  it('a second check that gives no verdict stops it too', () => {
    const r = run(['damaged', 'down']);
    stopped(r, [...BUILD, CHECK, ...AGAIN, CHECK], `${imageCheck.IMAGE_UNCHECKED} ${imageCheck.IMAGE_KEPT}`);
    inOrder(r, LINE, imageCheck.IMAGE_DAMAGED, imageCheck.IMAGE_UNCHECKED);
    expect(says(r, imageCheck.IMAGE_STILL_DAMAGED), r.out).toBe(false);
  }, TIMEOUT);

  it('a build without the cache that fails stops it', () => {
    const r = run(['damaged', 'whole'], [0, 1]);
    stopped(r, [...BUILD, CHECK, ...AGAIN], `${imageCheck.IMAGE_REBUILD_FAILED} ${imageCheck.IMAGE_KEPT}`);
    inOrder(r, LINE, imageCheck.IMAGE_DAMAGED, imageCheck.IMAGE_REBUILD_FAILED);
  }, TIMEOUT);

  it.each(['down', 'odd'])('a check that gives no verdict (%s) stops it and does not call the image damaged', (answer) => {
    const r = run([answer, 'whole']);
    stopped(r, [...BUILD, CHECK], `${imageCheck.IMAGE_UNCHECKED} ${imageCheck.IMAGE_KEPT}`);
    expect(says(r, 'holds empty')).toBe(false);
  }, TIMEOUT);

  it('an image whose name compose does not give is not taken as whole', () => {
    fs.writeFileSync(path.join(fake, 'no-name'), '');
    stopped(run(['whole']), BUILD, imageCheck.IMAGE_UNCHECKED);
  }, TIMEOUT);

  const text = (name: string) => new RegExp(`^${name}="(.+)"$`, 'm').exec(fs.readFileSync(path.join(root, 'image-check.sh'), 'utf8'))?.[1];

  it('a pinned image that is damaged is not called just built and gets no second build', () => {
    fs.writeFileSync(path.join(fake, 'config'), PINNED);
    const r = run(['damaged', 'whole']);
    expect(text('IMAGE_PULLED')).toContain('It was pulled and not built here');
    expect(text('IMAGE_IN_USE')).toContain('remove that container first');
    stopped(r, [...BUILD, CHECK], `${text('IMAGE_PULLED')} docker image rm manager-image docker pull manager-image ${text('IMAGE_IN_USE')} ${imageCheck.IMAGE_KEPT}`);
    expect(says(r, 'just built') || says(r, 'without the cache'), r.out).toBe(false);
  }, TIMEOUT);

  const DATA_DIR = "This run read the stack's data folder from the manager's container. If you remove that container, run this script again with that folder:";
  // Longer than a console line, at which Windows PowerShell breaks the text of an error.
  const LONG = `D:/the owner's bots/${'a folder with a long name/'.repeat(6)}data`;
  it.each([
    ['a plain folder', 'C:/dbm/data', "$env:HOST_DATA_DIR = 'C:/dbm/data'; .\\update.ps1"],
    ['a long folder with spaces and a single quote', LONG, `$env:HOST_DATA_DIR = '${LONG.replace("'", "''")}'; .\\update.ps1`],
  ])('a damaged ready image and the folder read from the container: the command that gives it again (%s), and pasted it gives that folder', (_what, folder, command) => {
    fs.writeFileSync(path.join(fake, 'config'), PINNED);
    fs.writeFileSync(path.join(fake, 'env'), `PATH=/bin\nHOST_DATA_DIR=${folder}\nTZ=UTC\n`);
    const r = run(['damaged', 'whole'], [], null);
    stopped(r, [...BUILD, CHECK], `docker pull manager-image ${text('IMAGE_IN_USE')} ${DATA_DIR} ${command} ${imageCheck.IMAGE_KEPT}`);
    expect(r.text.split(/\r?\n/)).toContain(`  ${command}`);
    fs.writeFileSync(path.join(tmp, 'update.ps1'), '[Console]::Out.Write("[$env:HOST_DATA_DIR]")\n');
    expect(powershell(['-Command', command], null).text).toBe(`[${folder}]`);
  }, TIMEOUT);

  it.each([
    ['a damaged ready image, the folder from the shell', PINNED, ['damaged'], 'C:/dbm/data', 'IMAGE_IN_USE'],
    ['an image built here that stays damaged, the folder from the container', BUILT, ['damaged', 'damaged'], null, 'IMAGE_STILL_DAMAGED'],
    ['a ready image without a verdict, the folder from the container', PINNED, ['down'], null, 'IMAGE_UNCHECKED'],
  ])('%s: no command that gives the folder again', (_what, config, verdicts, dataDir, sentence) => {
    fs.writeFileSync(path.join(fake, 'config'), config);
    fs.writeFileSync(path.join(fake, 'env'), 'HOST_DATA_DIR=C:/dbm/data\n');
    const r = run(verdicts, [], dataDir);
    expect(r.status, r.out).toBe(1);
    expect(says(r, `${text(sentence)} ${imageCheck.IMAGE_KEPT}`), r.out).toBe(true);
    expect(says(r, "read the stack's data folder") || r.out.includes('$env:HOST_DATA_DIR='), r.out).toBe(false);
  }, TIMEOUT);

  it.each(['down', 'odd'])('a check of a pinned image that gives no verdict (%s) stops it and speaks of no build', (answer) => {
    fs.writeFileSync(path.join(fake, 'config'), PINNED);
    const r = run([answer, 'whole']);
    stopped(r, [...BUILD, CHECK], `${imageCheck.IMAGE_UNCHECKED} ${imageCheck.IMAGE_KEPT}`);
    expect(r.out).not.toMatch(/built|building|holdsempty|dockerpull/i);
  }, TIMEOUT);

  it('a pinned image that is whole goes on like a built one', () => {
    fs.writeFileSync(path.join(fake, 'config'), PINNED);
    const r = run(['whole']);
    expect(r.status, r.out).toBe(0);
    expect(r.steps).toEqual([...BUILD, CHECK, UP]);
    expect(says(r, LINE), r.out).toBe(true);
    expect(r.out).not.toMatch(/cache|damaged|whole|pulled|built|building/i);
  }, TIMEOUT);

  it.each([
    ['prints nothing', '', '0'],
    ['prints a text that is not JSON', 'services: {', '0'],
    ['does not name the service', '{"services":{"caddy":{"build":{"context":"/x"}}}}', '0'],
    ['fails', BUILT, '1'],
  ])('a compose that does not say whether the image is built here (it %s) stops it', (_what, config, code) => {
    fs.writeFileSync(path.join(fake, 'config'), config);
    fs.writeFileSync(path.join(fake, 'config-exit'), code);
    const r = run(['whole']);
    stopped(r, BUILD, `${imageCheck.IMAGE_UNCHECKED} ${imageCheck.IMAGE_KEPT}`);
    expect(says(r, 'just built') || says(r, 'holds empty'), r.out).toBe(false);
  }, TIMEOUT);

  it.each(['missing', 'empty'])('a check file that is %s stops it', (how) => {
    if (how === 'empty') fs.writeFileSync(path.join(tmp, 'image-check.sh'), '');
    else fs.rmSync(path.join(tmp, 'image-check.sh'));
    stopped(run(['whole']), BUILD, 'image-check.sh is missing or damaged, so the manager\'s image was not checked.');
  }, TIMEOUT);

  it('a check file with Windows line endings gives docker the same text', () => {
    const file = path.join(tmp, 'image-check.sh');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n'));
    expect(run(['whole']).steps).toEqual([...BUILD, CHECK, UP]);
  }, TIMEOUT);
});
