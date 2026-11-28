import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import YAML from 'yaml';

// M8 lane 4: the deploy files. Rows 16 to 19 of the sheet's section 5; row 19 is [linux] and computer 1 runs it.

const root = path.resolve(__dirname, '../..');
const read = (f: string): string => fs.readFileSync(path.join(root, f), 'utf8');
const load = (f: string): any => YAML.parse(read(f), { merge: true });
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v && typeof v === 'object' ? Object.keys(v as object) : []);
const envKeys = (svc: any): string[] => {
  const env = svc.environment || {};
  return Array.isArray(env) ? env.map((e: string) => String(e).split('=')[0]) : Object.keys(env);
};
const labelKeys = (svc: any): string[] => {
  const l = svc.labels || {};
  return Array.isArray(l) ? l.map((e: string) => String(e).split('=')[0]) : Object.keys(l);
};
const laneCheck = (text: string): string => {
  const start = text.indexOf('lane_check() {');
  return text.slice(start, text.indexOf('\n}\n', start) + 3);
};
const psProbe = (text: string): string => (text.match(/^\s*\$probe = .*$/m) || [''])[0];

describe('m8 lane 4: the composes (row 16)', () => {
  const yundera = load('docker-compose.yml');
  const shield = yundera.services.discordbotmanager;
  const app = yundera.services.discordbotmanagerapp;
  const term = yundera.services.discordbotmanagerterminal;

  it("Yundera: AppShield's backend is the terminal service, on ttyd's port, and it waits for that service", () => {
    expect(shield.environment.BACKEND_HOST).toBe('discordbotmanagerterminal');
    expect(shield.environment.BACKEND_PORT).toBe('8080');
    expect(term.entrypoint[term.entrypoint.indexOf('-p') + 1]).toBe('8080');
    expect(list(shield.depends_on)).toEqual(['discordbotmanagerterminal']);
  });

  it('Yundera: no service sets MANAGER_GATE_NETWORK or joins internal, and no internal network or gate alias is left', () => {
    for (const svc of Object.values<any>(yundera.services)) {
      expect(envKeys(svc)).not.toContain('MANAGER_GATE_NETWORK');
      expect(list(svc.networks)).not.toContain('internal');
    }
    expect(Object.keys(yundera.networks)).not.toContain('internal');
    expect(read('docker-compose.yml')).not.toContain('discordbotmanagerapp-gate');
  });

  it('Yundera: the terminal service sets MANAGER_SOCKET to the manager\'s path; the manager stays on pcs with 8080 exposed', () => {
    expect(term.environment.MANAGER_SOCKET).toBe(app.environment.MANAGER_SOCKET);
    expect(term.environment.MANAGER_SOCKET).toBe('/run/dbm/manager.sock');
    expect(envKeys(term)).not.toContain('DBM_SOCKET');
    expect(list(app.networks)).toEqual(['pcs']);
    expect(list(app.expose)).toEqual(['8080']);
  });

  it('remote: the manager has no caddy label and no MANAGER_GATEWAY_SECRET, and keeps its two networks', () => {
    const remote = load('docker-compose.remote.yml');
    const mgr = remote.services.discordbotmanagerapp;
    expect(labelKeys(mgr).filter((k) => /caddy/i.test(k))).toEqual([]);
    for (const svc of Object.values<any>(remote.services)) expect(envKeys(svc)).not.toContain('MANAGER_GATEWAY_SECRET');
    expect(read('docker-compose.remote.yml')).not.toMatch(/MANAGER_GATEWAY_SECRET|X-DBM-Gateway/);
    expect(list(mgr.networks).sort()).toEqual(['dbm_internal', 'dbm_remote']);
    expect(mgr.ports).toBeUndefined();
  });

  it('standalone: the manager has no ports', () => {
    const standalone = load('docker-compose.standalone.yml');
    expect(standalone.services.discordbotmanagerapp.ports).toBeUndefined();
    expect(read('docker-compose.standalone.yml')).not.toContain('8090');
  });
});

describe('m8 lane 4: Authelia and setup.sh (row 17)', () => {
  it("Authelia's config names no PUBLIC_HOST, has no default redirection, and takes its TOTP issuer from AUTH_HOST", () => {
    const conf = read('authelia/configuration.yml');
    expect(conf).not.toContain('PUBLIC_HOST');
    expect(conf).not.toContain('default_redirection_url');
    expect(conf).toMatch(/^totp:\n {2}issuer: '\{\{ env "AUTH_HOST" \}\}'$/m);
  });

  it('the remote compose passes no PUBLIC_HOST to Authelia', () => {
    const authelia = load('docker-compose.remote.yml').services.authelia;
    expect(envKeys(authelia)).not.toContain('PUBLIC_HOST');
    expect(read('docker-compose.remote.yml')).not.toContain('PUBLIC_HOST');
  });

  it('setup.sh writes neither PUBLIC_HOST nor MANAGER_GATEWAY_SECRET, and its .env still holds AUTHELIA_HOST', () => {
    const text = read('setup.sh');
    expect(text).not.toContain('PUBLIC_HOST');
    expect(text).not.toContain('MANAGER_GATEWAY_SECRET');
    const envBlock = text.slice(text.indexOf('cat > "$ENV_FILE" <<EOF'), text.indexOf('\nEOF\n', text.indexOf('cat > "$ENV_FILE" <<EOF')));
    expect(envBlock).toMatch(/^AUTHELIA_HOST=\$AUTHELIA_HOST$/m);
    expect(envBlock).toMatch(/^BOT_DOMAIN_BASE=\$BOT_DOMAIN_BASE$/m);
  });

  it("setup.sh checks DNS for AUTHELIA_HOST and ends with how to open the manager over ssh", () => {
    const text = read('setup.sh');
    expect(text).toMatch(/getent ahostsv4 "\$AUTHELIA_HOST"/);
    expect(text).toContain("How should the bots' web pages be reached over HTTPS?");
    expect(text).toContain('Open the manager: ssh to this server, then \\`cd $SCRIPT_DIR && sudo ./dbm.sh\\`');
    expect(text).not.toMatch(/Manager URL/);
  });
});

// A sudo user who is not root needs sudo for dbm.sh's docker exec: setup.sh runs as root and adds no one to the docker group.
describe('m8 lane 4: the README on opening and updating the manager (review)', () => {
  const readme = read('README.md');
  const serverSection = readme.slice(readme.indexOf('<summary><b>Server on Linux'), readme.indexOf('**Prefer no public surface?**'));

  it("setup.sh tells no one to run dbm.sh without sudo", () => {
    expect(read('setup.sh')).not.toMatch(/(?<!sudo )\.\/dbm\.sh/);
  });

  it('the server section and the access table open the manager with sudo ./dbm.sh', () => {
    expect(serverSection.length).toBeGreaterThan(0);
    const beforeManual = serverSection.slice(0, serverSection.indexOf('docker compose -f docker-compose.remote.yml up -d'));
    expect(beforeManual).not.toMatch(/(?<!sudo )\.\/dbm\.sh/);
    expect(beforeManual).toContain('cd <the clone> && sudo ./dbm.sh');
    expect(readme).toContain('| Linux server (remote stack) | `ssh` to the server, then `sudo ./dbm.sh` in the clone |');
  });

  it("the Updating section says the recreate closes the terminal application and does not promise a reconnect", () => {
    const updating = readme.slice(readme.indexOf('**From the terminal application**'));
    const line = updating.slice(0, updating.indexOf('\n'));
    expect(line).not.toMatch(/reconnect/i);
    expect(line).toContain('The recreate closes the terminal application');
    expect(line).toContain('open it again and press M');
  });
});

describe('m8 lane 4: the lane probes (row 18)', () => {
  const probes: Array<[string, string]> = [
    ['setup.sh', laneCheck(read('setup.sh'))],
    ['update.sh', laneCheck(read('update.sh'))],
    ['update.ps1', psProbe(read('update.ps1'))],
  ];
  for (const [file, probe] of probes) {
    it(`${file}'s probe runs the container's own dbm.js api GET /api/manager/lanes and names no 127.0.0.1`, () => {
      expect(probe.length).toBeGreaterThan(0);
      expect(probe).toContain("'node /app/dist/cli/dbm.js api GET /api/manager/lanes --json'");
      expect(probe).not.toContain('127.0.0.1');
      expect(probe).not.toContain('fetch(');
    });
  }

  it("update.ps1's probe holds no inner double quote, which Windows PowerShell 5.1 would strip on its way to docker", () => {
    expect(psProbe(read('update.ps1')).split('"')).toHaveLength(3);
  });

  it('update.sh and update.ps1 pick the remote stack by AUTHELIA_HOST=', () => {
    expect(read('update.sh')).toContain("grep -q '^AUTHELIA_HOST=' .env");
    expect(read('update.ps1')).toContain("-Pattern '^AUTHELIA_HOST='");
    expect(read('update.sh')).not.toContain('PUBLIC_HOST');
    expect(read('update.ps1')).not.toContain('PUBLIC_HOST');
  });
});

describe('m8 lane 4: the image and the wrappers (decisions 6 and 17)', () => {
  it('the Dockerfile creates /run/dbm with mode 0755, sets MANAGER_SOCKET and keeps EXPOSE 8080', () => {
    const lines = read('Dockerfile').split('\n');
    const stage = lines.slice(lines.map((l) => /^FROM\s/i.test(l)).lastIndexOf(true) + 1);
    expect(stage).toContain('RUN mkdir -p /run/dbm && chmod 0755 /run/dbm');
    expect(stage).toContain('ENV MANAGER_SOCKET=/run/dbm/manager.sock');
    expect(stage).toContain('EXPOSE 8080');
    expect(read('Dockerfile')).not.toMatch(/static assets/);
  });

  it('dbm.ps1 has no DBM_LOCAL; dbm.sh keeps it with no --port in its usage', () => {
    expect(read('dbm.ps1')).not.toContain('DBM_LOCAL');
    expect(read('dbm.ps1')).not.toContain('--port');
    expect(read('dbm.sh')).toContain('DBM_LOCAL');
    expect(read('dbm.sh')).not.toContain('--port');
  });
});

// [linux] The probe in a real shell, against a fake docker that runs the probe's node with a fake dbm.js.
describe.skipIf(process.platform !== 'linux')('m8 lane 4: update.sh lane probe in a shell (row 19)', () => {
  let dir = '';
  let bin = '';
  let argsLog = '';
  beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm8-4-'));
  bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const fakeDbm = path.join(dir, 'dbm.js');
  argsLog = path.join(dir, 'dbm-args');
  fs.writeFileSync(fakeDbm, [
    "const fs = require('fs');",
    `fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));`,
    "const mode = process.env.LANES;",
    "if (mode === 'fail') { process.stderr.write('no socket\\n'); process.exit(1); }",
    "if (mode === 'refused') { console.log(JSON.stringify({ success: false, error: 'x' }, null, 2)); process.exit(1); }",
    "if (mode === 'garbage') { console.log('not json'); process.exit(0); }",
    "console.log(JSON.stringify({ success: true, blocker: mode === 'busy' ? 'a database restore is running on a' : null }, null, 2));",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(bin, 'docker'), [
    `#!${process.execPath}`,
    "const { spawnSync } = require('child_process');",
    'const [cmd, ...rest] = process.argv.slice(2);',
    "if (cmd === 'ps') { if (process.env.PS === 'up') console.log('discordbotmanagerapp'); process.exit(0); }",
    "if (cmd !== 'exec' || rest[0] !== 'discordbotmanagerapp') process.exit(9);",
    `const args = rest.slice(1).map((a) => a.split('/app/dist/cli/dbm.js').join(${JSON.stringify(fakeDbm)}));`,
    "const r = spawnSync(args[0], args.slice(1), { stdio: 'inherit' });",
    'process.exit(r.status === null ? 1 : r.status);',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(bin, 'docker'), 0o755);
  });
  afterAll(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
  const fn = laneCheck(read('update.sh'));
  const run = (env: Record<string, string>) => {
    try { fs.rmSync(argsLog); } catch { /* absent */ }
    return spawnSync('bash', ['-c', `set -uo pipefail\ndie() { echo "$*" >&2; exit 1; }\n${fn}\nlane_check && echo recreated`],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env }, encoding: 'utf-8' });
  };

  it('a blocker stops the recreate with its text, and dbm got the lanes call', () => {
    const r = run({ PS: 'up', LANES: 'busy' });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('recreated');
    expect(r.stderr).toContain('The stack was not recreated: a database restore is running on a');
    expect(JSON.parse(fs.readFileSync(argsLog, 'utf8'))).toEqual(['api', 'GET', '/api/manager/lanes', '--json']);
  });

  it('an empty answer lets the recreate go', () => {
    const r = run({ PS: 'up', LANES: 'quiet' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('recreated');
  });

  it('a failed probe stops it: dbm exits non-zero, answers success false, or prints no JSON', () => {
    for (const mode of ['fail', 'refused', 'garbage']) {
      const r = run({ PS: 'up', LANES: mode });
      expect(r.status, mode).toBe(1);
      expect(r.stdout, mode).not.toContain('recreated');
      expect(r.stderr, mode).toContain('did not say whether a database lane is running');
    }
  });

  it('a manager that is not running is not asked', () => {
    const r = run({ PS: 'down', LANES: 'fail' });
    expect(r.stdout).toContain('recreated');
    expect(fs.existsSync(argsLog)).toBe(false);
  });
});
