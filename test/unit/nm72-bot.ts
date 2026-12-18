// The bot NM72's lane tests start from: a git bot that hosts its managed database, built and started through the real
// lanes on nm72-fake.ts's docker. The test file mocks child_process and the modules around the lanes.
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { expect } from 'vitest';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { DIGEST_D, DIGEST_E, fake, resetFake } from './nm72-fake';
import { COMPANION_URL, FLEET_DB, SMDB } from './migrate-fake';

export const DB = FLEET_DB.containerName;
export const D_REF = `postgres@sha256:${DIGEST_D}`;
export const E_REF = `postgres@sha256:${DIGEST_E}`;

export function botFiles(h: { dir: string; repo: string }, id = 'b1') {
  const registryPath = () => path.join(h.dir, 'instances.json');
  const stored = (): any => JSON.parse(fs.readFileSync(registryPath(), 'utf-8')).instances[id];
  const composeFile = () => path.join(h.dir, 'bots', id, 'docker-compose.yml');
  const services = (): Record<string, any> => YAML.parse(fs.readFileSync(composeFile(), 'utf-8')).services;
  const setRecord = (patch: Record<string, unknown>) => {
    const reg = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
    reg.instances[id].fleetDb = { ...reg.instances[id].fleetDb, ...patch };
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete reg.instances[id].fleetDb[k];
    fs.writeFileSync(registryPath(), JSON.stringify(reg));
  };

  function reset(): void {
    resetFake();
    fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
    fs.rmSync(registryPath(), { force: true });
    fs.mkdirSync(path.join(h.repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n');
    fs.writeFileSync(path.join(h.repo, 'Dockerfile'), 'FROM node:20\n');
    containerManager.START_DB_READY.deadlineMs = 200;
    containerManager.START_DB_READY.pauseMs = 1;
  }

  /** b1 built and started with its database on D, recorded; the tag names D too. */
  async function runningBot(fleetDb: Record<string, unknown> = {}): Promise<void> {
    fake.images['postgres:16-alpine'] = { id: 'sha256:old', digests: [D_REF] };
    fake.images['sha256:old'] = { id: 'sha256:old', digests: [D_REF] };
    fake.versions['sha256:old'] = '16.4';
    fs.mkdirSync(path.join(h.dir, 'bots', id, 'env'), { recursive: true });
    fs.writeFileSync(registryPath(), JSON.stringify({ instances: { [id]: {
      id, sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB,
      envVars: { DATA_BACKEND: 'postgres' }, lastBuiltCommit: 'f'.repeat(40), updateToken: 'tok-b1-0123456789', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
      fleetDb: { ...FLEET_DB, password: 'pw', ...fleetDb },
    } } }));
    envManager.setEnvVars(id, { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: COMPANION_URL });
    expect((await containerManager.buildBot(id)).success).toBe(true);
    expect((await containerManager.startBot(id)).success).toBe(true);
    expect(fake.containers[DB]).toMatchObject({ service: 'fleet-postgres', imageId: 'sha256:old', state: 'running' });
    expect(stored().fleetDb).toMatchObject({ image: D_REF, definitionVersion: 1 });
  }

  return { registryPath, stored, composeFile, services, setRecord, reset, runningBot };
}
