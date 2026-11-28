import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const src = (p: string) => fs.readFileSync(path.resolve(__dirname, '../../src', p), 'utf8');

describe('remedies name the Build control', () => {
  const texts = [src('instance/fleetReplica.ts'), src('docker/containerManager.ts')];
  it('no remedy tells the operator to press Update or to rebuild the instance', () => {
    for (const t of texts) {
      expect(t).not.toMatch(/press Update|Press Update|Press Start \(or Update\)/);
      expect(t).not.toMatch(/rebuild it if a stopped re-seed|rebuilding the instance starts/);
    }
  });
  it('the stopped re-seed remedy names Build', () => {
    expect(src('instance/fleetReplica.ts')).toContain('press Build on its bot screen');
  });
});
