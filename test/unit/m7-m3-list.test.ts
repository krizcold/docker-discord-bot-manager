import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm7-m3-list-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const exec = (cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (cmd.startsWith('docker inspect')) done(new Error('Error: No such object'));
    else done(null, { stdout: '', stderr: '' });
  };
  return { ...real, exec, default: { ...real, exec } };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import { findAppCapabilities } from '../../src/config/appCapabilities';
import { createBotRoutes } from '../../src/webui/routes/bots';

const instance = (id: string, sourceUrl: string) => ({
  id, sanitizedName: id, displayName: id, titleName: id, status: 'running',
  sourceType: 'git', sourceUrl, envVars: {},
  createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z',
});

beforeEach(() => {
  fs.rmSync(path.join(tmp.dir, 'bots'), { recursive: true, force: true });
  for (const id of ['smdb', 'other']) fs.mkdirSync(path.join(tmp.dir, 'bots', id, 'env'), { recursive: true });
  fs.writeFileSync(path.join(tmp.dir, 'instances.json'), JSON.stringify({ instances: {
    smdb: instance('smdb', 'https://github.com/acme/fully-modular-discord-bot'),
    other: instance('other', 'https://github.com/acme/some-other-app'),
  } }));
});

afterAll(() => {
  fs.rmSync(tmp.dir, { recursive: true, force: true });
});

const router = createBotRoutes({ clients: new Set() } as any);
const list = async (): Promise<any> => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/' && l.route.methods.get);
  const out = { body: undefined as any };
  const res = { status() { return res; }, json(body: any) { out.body = body; return res; } };
  await layer.route.stack[layer.route.stack.length - 1].handle({ query: {}, body: {}, params: {}, headers: {} }, res);
  return out.body;
};

describe('m7 M3: the bot list says which bots have Bot settings', () => {
  it('decision 2: botSettings is true only for a source whose capability record declares a console', async () => {
    const body = await list();
    const byId = Object.fromEntries((body.bots as any[]).map((b) => [b.id, b]));
    expect(byId.smdb.botSettings).toBe(true);
    expect(byId.other.botSettings).toBe(false);
  });
});

describe('M10-13: the bot list names the other bots that use the database of a bot', () => {
  it('by their ids, from the stored Database URLs', async () => {
    const SOURCE = 'https://github.com/acme/fully-modular-discord-bot';
    const url = 'postgresql://u:p@smdb-fleet-postgres:5432/smdb';
    const key = findAppCapabilities(SOURCE)!.companionDb!.env.url;
    fs.writeFileSync(path.join(tmp.dir, 'instances.json'), JSON.stringify({ instances: {
      smdb: { ...instance('smdb', SOURCE), fleetDb: { containerName: 'smdb-fleet-postgres', user: 'smdb', db: 'smdb', volume: 'v' } },
      other: instance('other', SOURCE),
    } }));
    for (const id of ['smdb', 'other']) fs.writeFileSync(path.join(tmp.dir, 'bots', id, 'env', 'storage.json'), JSON.stringify({ vars: { [key]: url }, encrypted: {} }));
    expect(Object.fromEntries((await list()).bots.map((b: any) => [b.id, b.databaseUsers]))).toEqual({ smdb: ['other'], other: [] });
  });
});
