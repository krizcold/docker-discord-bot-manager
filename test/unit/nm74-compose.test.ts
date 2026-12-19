import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';

// NM74: the manager's clock is the TZ of the shell or the .env on the remote and standalone stacks, UTC when none is set.
const root = path.join(__dirname, '..', '..');
const load = (f: string): any => YAML.parse(fs.readFileSync(path.join(root, f), 'utf8'), { merge: true });

describe('NM74 the manager service names its time zone', () => {
  for (const f of ['docker-compose.remote.yml', 'docker-compose.standalone.yml']) {
    it(`${f}: the manager service has TZ: \${TZ:-UTC}`, () => {
      const env = load(f).services.discordbotmanagerapp.environment;
      expect(env.TZ).toBe('${TZ:-UTC}');
    });
  }
});
