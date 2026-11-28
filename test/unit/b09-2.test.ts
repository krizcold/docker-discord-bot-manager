import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'b09-2-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, dockerFails: false };
});

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const execFile = (_cmd: string, _args: any, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (h.dockerFails) done(Object.assign(new Error('docker: not answering'), { stderr: 'Cannot connect to the Docker daemon' }), '', '');
    else done(null, { stdout: '', stderr: '' });
  };
  const exec = (_cmd: string, opts: any, cb?: any) => (typeof opts === 'function' ? opts : cb)(null, { stdout: '', stderr: '' });
  return { ...real, exec, execFile, default: { ...real, exec, execFile } };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';

let dataDir = '';
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(h.dir, 't-'));
  process.env.DATA_DIR = dataDir;
  process.env.DATA_ROOT = path.join(dataDir, 'DATA');
  delete process.env.ENV_ENCRYPTION_KEY;
  h.dockerFails = false;
  vi.resetModules();
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

const routeCall = async (router: any, method: string, route: string, req: any) => {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  const out = { status: 200, body: undefined as any };
  const res = { status(code: number) { out.status = code; return res; }, json(b: any) { out.body = b; return res; } };
  await layer.route.stack[layer.route.stack.length - 1].handle({ query: {}, body: {}, params: {}, ...req }, res);
  return out;
};

const writeEnvStore = (botId: string, store: unknown) => {
  const dir = path.join(dataDir, 'bots', botId, 'env');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'storage.json'), JSON.stringify(store));
};

describe('fleet backups: a failed read is not an empty list', () => {
  it('a missing backup folder is an empty list', async () => {
    const fb = await import('../../src/instance/fleetBackup');
    expect(fb.listFleetBackups('nobot')).toEqual([]);
  });

  it('a backup folder that cannot be read throws instead of answering no backups', async () => {
    const fb = await import('../../src/instance/fleetBackup');
    const dir = path.join(dataDir, 'backups', 'b1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fleet-postgres'), 'not a folder');
    expect(() => fb.listFleetBackups('b1')).toThrow(/could not be read/);
  });
});

describe('the logs popup: docker giving no answer is not an empty project', () => {
  it('listProjectContainers answers null when docker does not answer', async () => {
    h.dockerFails = true;
    const dc = await import('../../src/docker/dockerClient');
    expect(await dc.listProjectContainers('app')).toBeNull();
  });

  it('an answering docker with no containers is an empty list', async () => {
    const dc = await import('../../src/docker/dockerClient');
    expect(await dc.listProjectContainers('app')).toEqual([]);
  });
});

describe('env editor: an undecryptable value is not a missing one', () => {
  it('hasRequiredEnvVars names an undecryptable token apart from missing', async () => {
    writeEnvStore('b1', { vars: {}, encrypted: { DISCORD_TOKEN: 'ffff:eeee' } });
    const env = await import('../../src/env/manager');
    const v = env.hasRequiredEnvVars('b1', 'DISCORD_TOKEN');
    expect(v.valid).toBe(false);
    expect(v.missing).toEqual([]);
    expect(v.undecryptable).toEqual(['DISCORD_TOKEN']);
  });

  it('buildBotEnvList marks the undecryptable row', async () => {
    writeEnvStore('b1', { vars: { PLAIN: 'x' }, encrypted: { DISCORD_TOKEN: 'ffff:eeee' } });
    const { buildBotEnvList } = await import('../../src/env/envList');
    const rows = buildBotEnvList(null, 'b1', 'DISCORD_TOKEN');
    expect(rows.find(r => r.key === 'DISCORD_TOKEN')?.undecryptable).toBe(true);
    expect(rows.find(r => r.key === 'PLAIN')?.undecryptable).toBeUndefined();
  });
});

describe('vault readers report a broken vault.json', () => {
  it('GET /vault/all-values answers vaultBroken on a torn vault.json', async () => {
    fs.writeFileSync(path.join(dataDir, 'vault.json'), '{torn');
    const { createVaultRoutes } = await import('../../src/webui/routes/vault');
    const res = await routeCall(createVaultRoutes(), 'get', '/all-values', {});
    expect(res.body.vaultBroken).toBe(true);
  });

  it('GET /recover-envs answers vaultBroken on a torn vault.json', async () => {
    fs.writeFileSync(path.join(dataDir, 'vault.json'), '{torn');
    const { createValidationRoutes } = await import('../../src/webui/routes/bots');
    const res = await routeCall(createValidationRoutes(), 'get', '/recover-envs', { query: { name: 'old' } });
    expect(res.body.vaultBroken).toBe(true);
  });

  it('a healthy vault answers vaultBroken false', async () => {
    const { createVaultRoutes } = await import('../../src/webui/routes/vault');
    const res = await routeCall(createVaultRoutes(), 'get', '/all-values', {});
    expect(res.body.vaultBroken).toBe(false);
  });
});

describe('B09-2 review: an unreadable store is not a missing value', () => {
  it('hasRequiredEnvVars on a torn storage.json reports the broken store and nothing missing', async () => {
    const dir = path.join(dataDir, 'bots', 'b1', 'env');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'storage.json'), '{"vars": {"DISC');
    const env = await import('../../src/env/manager');
    const v = env.hasRequiredEnvVars('b1', 'DISCORD_TOKEN');
    expect(v.valid).toBe(false);
    expect(v.missing).toEqual([]);
    expect(v.storeBroken).toBe(true);
  });

  it('fleetBackupScopeState is null when the env store cannot be read', async () => {
    const dir = path.join(dataDir, 'bots', 'b1', 'env');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'storage.json'), '{"vars": {"DISC');
    const fb = await import('../../src/instance/fleetBackup');
    const inst: any = { id: 'b1', sourceUrl: '', fleetDb: { containerName: 'pg' } };
    expect(fb.fleetBackupScopeState(inst)).toBeNull();
  });
});
