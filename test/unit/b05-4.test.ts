import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

describe('B05-4: the lock badge keeps telling the truth', () => {

  it('the config routes send an empty object for a body that parses to null', () => {
    for (const f of ['bots.ts', 'sources.ts']) {
      const src = fs.readFileSync(path.resolve(__dirname, '../../src/webui/routes', f), 'utf8');
      expect(src).toMatch(/if \(r\.ok\) parsed = r\.data \?\? \{\};/);
    }
  });
});
