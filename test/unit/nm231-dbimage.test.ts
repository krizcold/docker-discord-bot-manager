import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  process.env.TZ = 'America/Sao_Paulo';
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm231-dbimage-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import { dbImageScheduleTick, settingFile } from '../../src/instance/dbImageSchedule';
import { fake, resetFake } from './nm72-fake';
import { SMDB } from './migrate-fake';

const PG_OLD = `postgres@sha256:${'a'.repeat(64)}`;
const PG_TAG = 'postgres:16-alpine';
const DB = 'a-fleet-postgres';

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM231 the daily database image run', () => {
  it('a shutdown that begins while the state of a database is read: its line gives the reason and does not say that nothing was changed', async () => {
    resetFake();
    fake.images['sha256:pg-old'] = { id: 'sha256:pg-old', digests: [PG_OLD] };
    fake.images[PG_TAG] = fake.images['sha256:pg-old'];
    fake.versions['sha256:pg-old'] = '16.10';
    const service = { image: PG_OLD, container_name: DB, volumes: [`${DB}-data:/var/lib/data`] };
    fake.containers[DB] = { project: 'a', service: 'fleet-postgres', image: PG_OLD, imageId: 'sha256:pg-old', state: 'running', created: 1, def: JSON.stringify(service) };
    fs.mkdirSync(path.join(h.dir, 'bots', 'a'), { recursive: true });
    fs.writeFileSync(path.join(h.dir, 'bots', 'a', 'docker-compose.yml'), YAML.stringify({ services: { app: { image: 'a-app', container_name: 'a-app' }, 'fleet-postgres': service } }));
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { a: {
      id: 'a', sanitizedName: 'a', displayName: 'A', titleName: 'a', status: 'running', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB, envVars: {},
      lastBuiltCommit: 'f'.repeat(40), updateToken: 'tok-a-0123456789', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
      fleetDb: { containerName: DB, user: 'smdb', db: 'smdb', volume: 'a-pgdata', password: 'pw', image: PG_OLD, definitionVersion: 1 },
    } } }));
    fake.extra = (_cmd, args) => {
      if (args.includes('{{.State.Status}}') && args.includes(DB)) containerManager.beginShutdown();
      return undefined;
    };
    await dbImageScheduleTick(new Date(2026, 11, 19, 5, 0).getTime());
    expect(JSON.parse(fs.readFileSync(settingFile(), 'utf-8')).lastRun.results).toEqual([expect.objectContaining({
      container: DB, outcome: 'skipped',
      text: `A: ${DB} skipped: the manager is shutting down, so this was refused; retry once it is back up; it is tried at the next run`,
    })]);
  }, 30_000);
});
