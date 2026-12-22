import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { validateName } from '../../src/naming';

const file = path.resolve(__dirname, '../../authelia/configuration.yml');

// Authelia renders the file as a Go template; only `if env` and `env` are used in it.
function config(env: Record<string, string>): any {
  const text = fs.readFileSync(file, 'utf8')
    .replace(/\{\{- if env "(\w+)" \}\}([\s\S]*?)\{\{- end \}\}/g, (_, name, body) => (env[name] ? body : ''))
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

  it('writes no rule without BOT_DOMAIN_BASE', () => {
    expect(config({ ...env('two_factor'), BOT_DOMAIN_BASE: '' }).access_control.rules ?? []).toEqual([]);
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
