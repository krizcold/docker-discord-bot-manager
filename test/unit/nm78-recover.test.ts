import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/casaos/detector', () => ({ getDeploymentMode: async () => 'docker' }));

import { recreateScript } from '../../src/manager/selfUpdate';

// A fake docker on PATH records every call in $FAKE/log. The Nth `compose up` exits with line N of
// $FAKE/upcodes, a failing one with REASON on standard error; `compose ps` prints $FAKE/ps, `inspect` prints $FAKE/inspect-<id>, `network ls` prints
// $FAKE/nets and `network inspect` prints $FAKE/net-<network>.
const REASON = 'Error response from daemon: the fake up failed';
const FAKE_DOCKER = [
  '#!/bin/sh',
  'echo "$*" >> "$FAKE/log"',
  'case "$1" in',
  'compose)',
  '  case " $* " in',
  '  *" up "*) n=$(( $(cat "$FAKE/ups" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAKE/ups"; code=$(sed -n "${n}p" "$FAKE/upcodes"); [ "${code:-0}" = 0 ] || echo "' + REASON + '" >&2; exit "${code:-0}";;',
  '  *" ps "*) cat "$FAKE/ps"; exit 0;;',
  '  esac;;',
  'inspect) cat "$FAKE/inspect-$4"; exit 0;;',
  'network)',
  '  case "$2" in',
  '  ls) cat "$FAKE/nets";;',
  '  inspect) cat "$FAKE/net-$5" 2>/dev/null;;',
  '  esac;;',
  'esac',
  'exit 0',
  '',
].join('\n');

const root = path.join(__dirname, '../..');
const STALE = 'failed to set up container networking: endpoint with name discordbotmanagerapp already exists in network dbm_internal';

let tmp: string;
let fake: string;
let bin: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nm78-'));
  fake = path.join(tmp, 'fake');
  bin = path.join(tmp, 'bin');
  fs.mkdirSync(fake);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER);
  fs.chmodSync(path.join(bin, 'docker'), 0o755);
  fs.copyFileSync(path.join(root, 'stack-recover.sh'), path.join(tmp, 'stack-recover.sh'));
  fs.writeFileSync(path.join(fake, 'log'), '');
  fs.writeFileSync(path.join(fake, 'ps'), 'c1\nc2\n');
  fs.writeFileSync(path.join(fake, 'inspect-c2'), 'running /caddy \n');
  fs.writeFileSync(path.join(fake, 'nets'), 'bridge\ndbm_internal\ndbm_remote\n');
  fs.writeFileSync(path.join(fake, 'net-dbm_internal'), 'discordbotmanagerapp\n');
  fs.writeFileSync(path.join(fake, 'net-dbm_remote'), 'caddy\ndiscordbotmanagerapp\n');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function stage(upCodes: number[], c1Error: string): void {
  fs.writeFileSync(path.join(fake, 'upcodes'), upCodes.join('\n') + '\n');
  fs.writeFileSync(path.join(fake, 'inspect-c1'), `created /discordbotmanagerapp ${c1Error}\n`);
}

const helperCommand = () => recreateScript('dbm', 'docker-compose.remote.yml', false).replace(/^sleep 2; /, '');

function updateShCommand(): string {
  const line = fs.readFileSync(path.join(root, 'update.sh'), 'utf-8').split('\n').find((l) => l.includes('stack-recover.sh'));
  expect(line, 'update.sh calls stack-recover.sh').toBeDefined();
  return `die() { echo "$*" >&2; exit 1; }\nCOMPOSE=docker-compose.remote.yml\n${line}`;
}

function run(command: string): { status: number | null; out: string; stdout: string; calls: string[] } {
  const env = { ...process.env, FAKE: fake.replace(/\\/g, '/'), PATH: bin + path.delimiter + process.env.PATH };
  const r = spawnSync('sh', ['-c', command], { cwd: tmp, env, encoding: 'utf-8' });
  const calls = fs.readFileSync(path.join(fake, 'log'), 'utf-8').split('\n').filter(Boolean);
  return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, calls };
}

const changes = (calls: string[]) => calls.filter((c) => / up /.test(` ${c} `) || /^rm /.test(c) || /^network disconnect /.test(c));
const ups = (calls: string[]) => calls.filter((c) => / up /.test(` ${c} `));

const paths: Array<[string, () => string, string]> = [
  ['the self-update helper', helperCommand, 'compose -p dbm -f docker-compose.remote.yml up -d --remove-orphans'],
  ['update.sh', updateShCommand, 'compose -f docker-compose.remote.yml up -d'],
];

for (const [name, command, up] of paths) {
  describe(`NM78 ${name} recovers once from a stale network endpoint`, () => {
    it('runs no recovery when up succeeds', () => {
      stage([0], STALE);
      const r = run(command());
      expect(r.status, r.out).toBe(0);
      expect(r.calls).toEqual([up]);
    }, 30000);

    it('removes the created container, then disconnects its name in each network that lists it, then runs up once more', () => {
      stage([1, 0], STALE);
      const r = run(command());
      expect(r.status, r.out).toBe(0);
      expect(changes(r.calls)).toEqual([
        up,
        'rm c1',
        'network disconnect -f dbm_internal discordbotmanagerapp',
        'network disconnect -f dbm_remote discordbotmanagerapp',
        up,
      ]);
      expect(r.out).toContain('Removed the container discordbotmanagerapp');
      expect(r.out).toContain('Removed the stale endpoint discordbotmanagerapp from the network dbm_remote.');
      expect(r.out).toContain('[ok] The stack came up after the stale network endpoints were removed.');
    }, 30000);

    it('keeps the original failure and changes nothing when the error is another one', () => {
      stage([1, 0], 'driver failed programming external connectivity: port is already allocated');
      const r = run(command());
      expect(r.status).not.toBe(0);
      expect(changes(r.calls)).toEqual([up]);
      if (name === 'update.sh') expect(r.out).toContain('docker compose up failed.');
      else expect(r.stdout.indexOf(REASON), "NM159 the manager reads the helper's standard output, so compose's reason is there, in its place").toBe(0);
    }, 30000);

    it('stops when the second up fails too', () => {
      stage([1, 1, 0], STALE);
      const r = run(command());
      expect(r.status).not.toBe(0);
      expect(ups(r.calls)).toEqual([up, up]);
      expect(r.out).toContain('docker compose up failed again');
      if (name === 'update.sh') expect(r.out).toContain('docker compose up failed.');
    }, 30000);
  });
}
