import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { validateName } from '../../src/naming';

const file = path.resolve(__dirname, '../../authelia/configuration.yml');

// Authelia renders the file as a Go template; only `env` is used in it.
function config(env: Record<string, string>): any {
  const text = fs.readFileSync(file, 'utf8')
    .replace(/\{\{ env "(\w+)" \}\}/g, (_, name) => env[name] ?? '');
  expect(text).not.toContain('{{');
  return parse(text);
}

const BASE = 'dbot.example.com';
const env = (policy: string) => ({ BOT_DOMAIN_BASE: BASE, COOKIE_DOMAIN: BASE, AUTH_HOST: `auth.${BASE}`, ACCESS_POLICY: policy });

describe("Authelia's access rules", () => {
  for (const policy of ['two_factor', 'one_factor']) {
    it(`the dev rule stands first, password only, for admins and devs; the general rule admits admins alone (${policy})`, () => {
      expect(config(env(policy)).access_control).toEqual({
        default_policy: 'deny',
        rules: [
          { domain: `*.dev.${BASE}`, policy: 'one_factor', subject: ['group:admins', 'group:devs'] },
          { domain: `*.${BASE}`, policy, subject: ['group:admins'] },
        ],
      });
    });
  }

  it('no rule is left out by a condition, and the remote compose refuses an empty BOT_DOMAIN_BASE at every place it reads it', () => {
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/\{\{-? *(if|end)\b/);
    const compose = fs.readFileSync(path.resolve(__dirname, '../../docker-compose.remote.yml'), 'utf8');
    const { services } = parse(compose);
    const refusal = "${BOT_DOMAIN_BASE:?set BOT_DOMAIN_BASE in .env to the name the bots' web addresses end in, e.g. dbot.example.com}";
    expect(services.discordbotmanagerapp.environment.BOT_DOMAIN_BASE).toBe(refusal);
    expect(services.authelia.environment.BOT_DOMAIN_BASE).toBe(refusal);
    expect(compose.match(/\$\{?BOT_DOMAIN_BASE\b/g)).toHaveLength(2);
  });

  it('NM159 the remote compose refuses an empty AUTHELIA_HOST, COOKIE_DOMAIN or ACME_EMAIL at every place it reads it; the standalone one names none', () => {
    const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '../..', f), 'utf8');
    const { environment, labels } = parse(read('docker-compose.remote.yml')).services.authelia;
    for (const [name, at] of [['AUTHELIA_HOST', [environment.AUTH_HOST, labels.caddy_0]], ['COOKIE_DOMAIN', [environment.COOKIE_DOMAIN]], ['ACME_EMAIL', [labels['caddy_1.email']]]] as const) {
      for (const value of at) expect(value).toMatch(new RegExp(`^\\$\\{${name}:\\?set ${name} in \\.env to [^{}]+, e\\.g\\. \\S+\\}$`));
      expect(read('docker-compose.remote.yml').match(new RegExp(`\\$\\{?${name}\\b`, 'g'))).toHaveLength(at.length);
      expect(read('docker-compose.standalone.yml')).not.toContain(name);
    }
  });
});

describe('the address Authelia picks its rule by', () => {
  it('is the one Caddy saw: the remote compose trusts no caller to name it', () => {
    const { services } = parse(fs.readFileSync(path.resolve(__dirname, '../../docker-compose.remote.yml'), 'utf8'));
    const labels = Object.values<any>(services).flatMap(service => Object.keys(service.labels ?? {}));
    expect(labels).toContain('caddy_1.email');
    expect(labels.filter(label => label.includes('trusted_proxies'))).toEqual([]);
  });
});

describe("Authelia's session", () => {
  it('ends after 1 idle hour or 8 hours in all, with "remember me" off', () => {
    const { cookies } = config(env('two_factor')).session;
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatchObject({ domain: BASE, inactivity: '1h', expiration: '8h', remember_me: -1 });
  });
});

describe('an update that restarts Authelia', () => {
  for (const file of ['update.sh', 'update.ps1', 'src/manager/selfUpdate.ts']) {
    it(`${file} says that it logs everyone out`, () => {
      const text = fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
      expect(text).toContain('logs everyone out');
      expect(text).not.toContain('every admin session');
    });
  }
});

describe('the name of the dev sites', () => {
  for (const name of ['dev', 'auth', 'manager']) {
    it(`a bot cannot be called ${name}`, () => {
      const out = validateName(name === 'dev' ? 'D-e v!' : name, []);
      expect(out.valid).toBe(false);
      expect(out.errors).toContain(`"${name}" is a reserved system name`);
    });
  }
});
