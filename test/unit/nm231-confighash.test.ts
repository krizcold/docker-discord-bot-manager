import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tmp: string;
const savedDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nm231-confighash-'));
  process.env.DATA_DIR = path.join(tmp, 'mgr');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedDataDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = savedDataDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('NM231 the config list gives back the record of the text the repository offered', () => {
  it('for a saved file the repository has and for one it does not have, and none for a file saved without a record', async () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'conf'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docker-compose.yml'), 'services:\n  app:\n    image: x\n    volumes:\n      - ./conf/a.yml:/app/a.yml\n');
    fs.writeFileSync(path.join(repo, 'conf', 'a.yml'), 'a: 1\n');
    const cfm = await import('../../src/config/configFileManager');
    const { buildBotConfigList } = await import('../../src/env/envList');
    const offeredA = cfm.textHash('a: 0\n');
    const offeredGone = cfm.textHash('gone: 0\n');
    cfm.setConfigFiles('b1', [
      { path: '/app/a.yml', body: 'a: 2\n', defaultHash: offeredA },
      { path: '/app/gone.yml', body: 'gone: 1\n', defaultHash: offeredGone },
      { path: '/app/own.yml', body: 'own: 1\n' },
    ]);
    expect(buildBotConfigList(repo, 'b1').map(f => [f.path, f.body, f.defaultHash])).toEqual([
      ['/app/a.yml', 'a: 2\n', offeredA],
      ['/app/gone.yml', 'gone: 1\n', offeredGone],
      ['/app/own.yml', 'own: 1\n', undefined],
    ]);
  });
});
