import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// A fake docker (docker.cmd running this script under node) records every call in $FAKE/log. The Nth `compose up`
// exits with line N of $FAKE/upcodes; `compose ps` prints $FAKE/ps, `inspect` prints $FAKE/inspect-<id>,
// `network ls` prints $FAKE/nets and `network inspect` prints $FAKE/net-<network>. `compose config --services`
// prints $FAKE/services. With $FAKE/refusal, every compose call prints it as an error and exits 1, as compose does for
// a file it cannot load.
const FAKE_DOCKER_JS = `
const fs = require('fs');
const path = require('path');
const F = process.env.FAKE;
const a = process.argv.slice(2);
const read = (n) => { try { return fs.readFileSync(path.join(F, n), 'utf8'); } catch { return null; } };
fs.appendFileSync(path.join(F, 'log'), a.join(' ') + '\\n');
const last = a[a.length - 1];
if (a[0] === 'compose' && read('refusal')) {
  process.stderr.write(read('refusal') + '\\n');
  process.exitCode = 1;
} else if (a[0] === 'compose' && a.includes('up')) {
  const n = Number(read('ups') || 0) + 1;
  fs.writeFileSync(path.join(F, 'ups'), String(n));
  process.exitCode = Number((read('upcodes') || '').split('\\n')[n - 1]) || 0;
} else if (a[0] === 'compose' && a.includes('--images')) {
  process.stdout.write('manager-image');
} else if (a[0] === 'compose' && last === 'json') {
  process.stdout.write('{"services":{"discordbotmanagerapp":{"build":{"context":"."}}}}');
} else if (a[0] === 'run') {
  process.stdout.write('whole');
} else if (a[0] === 'compose' && a.includes('--services')) {
  process.stdout.write(read('services') || '');
} else if (a[0] === 'compose' && a.includes('ps')) {
  process.stdout.write(read('ps') || '');
} else if (a[0] === 'inspect') {
  process.stdout.write(read('inspect-' + last) || '');
} else if (a[0] === 'network' && a[1] === 'ls') {
  process.stdout.write(read('nets') || '');
} else if (a[0] === 'network' && a[1] === 'inspect') {
  process.stdout.write(read('net-' + last) || '');
}
`;

const root = path.join(__dirname, '../..');
const STALE = 'failed to set up container networking: endpoint with name discordbotmanagerapp already exists in network dbm_internal';
const UP = 'compose -f docker-compose.remote.yml up -d';

const hasPowershell = process.platform === 'win32'
  && spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { encoding: 'utf-8' }).status === 0;

let tmp: string;
let fake: string;
let bin: string;

beforeEach(() => {
  if (!hasPowershell) return;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nm80-'));
  fake = path.join(tmp, 'fake');
  bin = path.join(tmp, 'bin');
  fs.mkdirSync(fake);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'fake-docker.js'), FAKE_DOCKER_JS);
  fs.writeFileSync(path.join(bin, 'docker.cmd'), `@"${process.execPath}" "${path.join(bin, 'fake-docker.js')}" %*\r\n@exit /b %errorlevel%\r\n`);
  fs.copyFileSync(path.join(root, 'stack-recover.ps1'), path.join(tmp, 'stack-recover.ps1'));
  fs.writeFileSync(path.join(fake, 'log'), '');
  fs.writeFileSync(path.join(fake, 'ps'), 'c1\nc2\nc3\n');
  fs.writeFileSync(path.join(fake, 'inspect-c2'), 'running /caddy failed to set up container networking: endpoint with name caddy already exists in network dbm_internal\n');
  fs.writeFileSync(path.join(fake, 'inspect-c3'), 'created /authelia failed to set up container networking: endpoint with name discordbotmanagerapp already exists in network dbm_internal\n');
  fs.writeFileSync(path.join(fake, 'nets'), 'bridge\ndbm_internal\ndbm_remote\n');
  fs.writeFileSync(path.join(fake, 'net-bridge'), 'discordbotmanagerapp2\n');
  fs.writeFileSync(path.join(fake, 'net-dbm_internal'), 'discordbotmanagerapp\n');
  fs.writeFileSync(path.join(fake, 'net-dbm_remote'), 'caddy\ndiscordbotmanagerapp\n');
});

afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function stage(upCodes: number[], c1Error: string): void {
  fs.writeFileSync(path.join(fake, 'upcodes'), upCodes.join('\n') + '\n');
  fs.writeFileSync(path.join(fake, 'inspect-c1'), `created /discordbotmanagerapp ${c1Error}\n`);
}

function recreateBlock(): string {
  const lines = fs.readFileSync(path.join(root, 'update.ps1'), 'utf-8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('Write-Host "==> Recreating'));
  const end = lines.findIndex((l, i) => i > start && l === '}');
  expect(start, 'update.ps1 has the recreate step').toBeGreaterThanOrEqual(0);
  expect(end, 'the recreate step ends with a closing brace').toBeGreaterThan(start);
  return lines.slice(start, end + 1).join('\n');
}

function run(): { status: number | null; out: string; calls: string[] } {
  const script = path.join(tmp, 'run.ps1');
  fs.writeFileSync(script, `$ErrorActionPreference = 'Stop'\n$compose = 'docker-compose.remote.yml'\n${recreateBlock()}\nWrite-Host 'after-up'\n`);
  return powershell(script);
}

function powershell(script: string): { status: number | null; out: string; calls: string[] } {
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const env = { ...process.env, FAKE: fake, [pathKey]: bin + path.delimiter + (process.env[pathKey] || '') };
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { cwd: tmp, env, encoding: 'utf-8' });
  const calls = fs.readFileSync(path.join(fake, 'log'), 'utf-8').split(/\r?\n/).filter(Boolean);
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls };
}

const changes = (calls: string[]) => calls.filter((c) => / up /.test(` ${c} `) || /^rm /.test(c) || /^network disconnect /.test(c));
const ups = (calls: string[]) => calls.filter((c) => / up /.test(` ${c} `));

describe.skipIf(!hasPowershell)('NM80 update.ps1 recovers once from a stale network endpoint (skipped where powershell.exe is absent, as on the Linux CI job)', () => {
  it('runs no recovery when up succeeds', () => {
    stage([0], STALE);
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toEqual([UP]);
    expect(r.out).toContain('after-up');
  }, 60000);

  it('removes the created container, then disconnects its name in each network that lists it, then runs up once more', () => {
    stage([1, 0], STALE);
    const r = run();
    expect(r.calls, 'a running container is never removed, whatever its error says').not.toContain('rm c2');
    expect(r.calls, 'a created container whose error names another container is not removed').not.toContain('rm c3');
    expect(r.out).not.toContain('Removed the container authelia');
    expect(r.calls.some((c) => c.startsWith('network disconnect -f bridge ')), 'a member whose name only contains the name is not disconnected').toBe(false);
    expect(r.status, r.out).toBe(0);
    expect(changes(r.calls)).toEqual([
      UP,
      'rm c1',
      'network disconnect -f dbm_internal discordbotmanagerapp',
      'network disconnect -f dbm_remote discordbotmanagerapp',
      UP,
    ]);
    expect(r.out).toContain('Removed the container discordbotmanagerapp, which Docker left in state created');
    expect(r.out).toContain('Removed the stale endpoint discordbotmanagerapp from the network dbm_remote.');
    expect(r.out).toContain('[ok] The stack came up after the stale network endpoints were removed.');
    expect(r.out).toContain('after-up');
  }, 60000);

  it('keeps the original failure and changes nothing when the error is another one', () => {
    stage([1, 0], 'driver failed programming external connectivity: port is already allocated');
    const r = run();
    expect(r.status).not.toBe(0);
    expect(changes(r.calls)).toEqual([UP]);
    expect(r.out).toContain('nothing was recovered');
    expect(r.out).toContain('docker compose up failed (exit 1)');
    expect(r.out).not.toContain('after-up');
  }, 60000);

  it('stops when the second up fails too', () => {
    stage([1, 1, 0], STALE);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(ups(r.calls)).toEqual([UP, UP]);
    expect(r.out).toContain('docker compose up failed again');
    expect(r.out).toContain('docker compose up failed (exit 1)');
    expect(r.out).not.toContain('after-up');
  }, 60000);
});

describe.skipIf(!hasPowershell)('NM159 update.ps1 and an Authelia that started before its files changed', () => {
  const RESTART = 'compose -f docker-compose.remote.yml restart authelia';
  const update = (started: string, changedAt: string, services = 'discordbotmanagerapp\ncaddy\nauthelia\n') => {
    fs.writeFileSync(path.join(bin, 'git.cmd'), '@echo abc\r\n@exit /b 0\r\n');
    for (const f of ['update.ps1', 'image-check.sh', 'docker-compose.remote.yml']) fs.copyFileSync(path.join(root, f), path.join(tmp, f));
    fs.writeFileSync(path.join(tmp, '.env'), 'AUTHELIA_HOST=auth.dbot.example.com\n');
    fs.mkdirSync(path.join(tmp, 'authelia'));
    for (const [f, at] of [['configuration.yml', '2026-01-01T00:00:00Z'], ['users_database.yml', changedAt]]) {
      fs.writeFileSync(path.join(tmp, 'authelia', f), 'a: 1\n');
      fs.utimesSync(path.join(tmp, 'authelia', f), new Date(at), new Date(at));
    }
    fs.writeFileSync(path.join(fake, 'services'), services);
    fs.writeFileSync(path.join(fake, 'inspect-authelia'), started);
    const r = powershell(path.join(tmp, 'update.ps1'));
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toContain(UP);
    expect(r.out).toContain('[ok] Bot Manager updated.');
    return r;
  };

  it('restarts it, though this run pulled no change', () => {
    const r = update('2026-02-01T00:00:00.123456789Z\n', '2026-02-01T00:00:01Z');
    expect(r.out).toContain('Authelia started before its settings files last changed - restarting Authelia (this logs everyone out)');
    expect(r.calls).toContain(RESTART);
  }, 60000);

  it('leaves it running when the files are older than its start', () => {
    expect(update('2026-02-01T00:00:00.123456789Z\n', '2026-01-31T23:59:59Z').calls).not.toContain(RESTART);
  }, 60000);

  it('restarts it and says so when docker does not give its start time', () => {
    const r = update('', '2026-01-01T00:00:00Z');
    expect(r.out).toContain('Docker did not say when Authelia started - restarting Authelia');
    expect(r.calls).toContain(RESTART);
  }, 60000);

  it('a stack without Authelia restarts nothing', () => {
    expect(update('', '2026-02-01T00:00:01Z', 'discordbotmanagerapp\n').calls).not.toContain(RESTART);
  }, 60000);
});

describe.skipIf(!hasPowershell)('NM104 a compose file that compose refuses for a missing BOT_DOMAIN_BASE', () => {
  const REFUSAL = 'required variable BOT_DOMAIN_BASE is missing a value';

  it('update.ps1 stops at the build with the text, and the stack was not touched', () => {
    fs.writeFileSync(path.join(fake, 'refusal'), REFUSAL);
    fs.writeFileSync(path.join(bin, 'git.cmd'), '@echo abc\r\n@exit /b 0\r\n');
    for (const f of ['update.ps1', 'image-check.sh', 'docker-compose.remote.yml']) fs.copyFileSync(path.join(root, f), path.join(tmp, f));
    fs.writeFileSync(path.join(tmp, '.env'), 'AUTHELIA_HOST=auth.dbot.example.com\n');
    const r = powershell(path.join(tmp, 'update.ps1'));
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(REFUSAL);
    expect(r.out).toContain('docker compose build failed (exit 1)');
    expect(r.calls).toEqual(['compose -f docker-compose.remote.yml build']);
  }, 60000);

  it('stack-recover.ps1 passes the text on and removes nothing', () => {
    stage([1, 0], STALE);
    fs.writeFileSync(path.join(fake, 'refusal'), REFUSAL);
    const script = path.join(tmp, 'recover-only.ps1');
    fs.writeFileSync(script, "& \"$PSScriptRoot/stack-recover.ps1\" -Compose 'docker-compose.remote.yml' -UpArgs @('up', '-d')\nexit $LASTEXITCODE\n");
    const r = powershell(script);
    expect(r.status).toBe(1);
    expect(r.out).toContain(REFUSAL);
    expect(r.calls).toEqual(['compose -f docker-compose.remote.yml ps -a -q']);
  }, 60000);
});
