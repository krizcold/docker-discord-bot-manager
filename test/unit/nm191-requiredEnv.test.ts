import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm191-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), bot: {} as Record<string, unknown>, fields: [] as unknown[], modeError: '' };
});

vi.mock('../../src/docker/containerManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/containerManager')>()),
  getBot: (id: string) => (id === 'b1' ? h.bot : undefined),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => {
    if (h.modeError) throw new Error(h.modeError);
    return 'docker';
  },
}));
vi.mock('../../src/source/sourceManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/source/sourceManager')>()),
  getSourceRepoPath: () => h.repo,
}));
vi.mock('../../src/config/appCapabilities', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/config/appCapabilities')>();
  return { ...real, findAppCapabilities: (url?: string) => (url === 'fields' ? { wizardFields: h.fields } : real.findAppCapabilities(url)) };
});
vi.mock('../../src/instance/fleetReplica', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/fleetReplica')>()),
  getFleetReplicaStatus: async () => ({ present: true }),
}));
vi.mock('../../src/instance/fleetBackup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/fleetBackup')>()),
  fleetBackupStatus: () => ({ copy: null }),
}));
vi.mock('../../src/instance/fleetCopyWatch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/fleetCopyWatch')>()),
  joinView: () => null,
  rebuildView: () => null,
}));

import * as fs from 'fs';
import * as path from 'path';
import * as envManager from '../../src/env/manager';
import { requiredEnvView } from '../../src/env/envList';
import { getBotDir, getEnvPath } from '../../src/git/repoManager';
import { createBotRoutes } from '../../src/webui/routes/bots';

const COMPOSE = `services:
  bot:
    image: x
    environment:
      DISCORD_TOKEN: ''
      GUILD_ID: ''   # required
      CLIENT_ID: ''  # required
      REGION: eu     # required
      NOTE: ''
`;
const LOST = 'no longer decrypts, and the bot does not start until it is entered again with E Env or the encryption key is restored';
const store = () => path.join(getEnvPath('b1'), 'storage.json');
const compose = (text: string) => fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), text);
const view = (sourceUrl?: string, deployed: string | null = null) => requiredEnvView(deployed, h.repo, 'b1', 'DISCORD_TOKEN', sourceUrl);

const stack: any[] = (createBotRoutes({ clients: new Set() } as any) as any).stack;
const get = async (route: string) => {
  const layer = stack.find((l) => l.route?.path === route && l.route.methods.get);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1' }, query: {}, body: {} }, res);
  return { status: res.statusCode, body: res.body };
};

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fs.rmSync(h.repo, { recursive: true, force: true });
  fs.mkdirSync(h.repo, { recursive: true });
  fs.mkdirSync(path.join(h.repo, '.git'));
  fs.writeFileSync(path.join(h.repo, '.git', 'index'), 'x');
  compose(COMPOSE);
  fs.mkdirSync(getEnvPath('b1'), { recursive: true });
  fs.rmSync(store(), { force: true });
  h.bot = { id: 'b1', name: 'b1', displayName: 'b1', sanitizedName: 'b1', sourceId: 's1', sourceType: 'git', tokenVarName: 'DISCORD_TOKEN', fleetDbReplica: { slot: 'a' } };
  h.fields = [];
  h.modeError = '';
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM191: the required variables without a value', () => {
  it('names those not stored, and not one the compose gives a value or one that is not required', () => {
    expect([...view().missing].sort()).toEqual(['CLIENT_ID', 'DISCORD_TOKEN', 'GUILD_ID']);
    expect(view().unread).toBeUndefined();
  });

  it('counts a blank stored value as none, also over a value in the compose', () => {
    envManager.setEnvVars('b1', { DISCORD_TOKEN: 'tok-secret', CLIENT_ID: '1', GUILD_ID: '  ', REGION: '' });
    expect([...view().missing].sort()).toEqual(['GUILD_ID', 'REGION']);
  });

  it('names nothing when all are filled in, and never a value', () => {
    envManager.setEnvVars('b1', { DISCORD_TOKEN: 'tok-secret', CLIENT_ID: '1', GUILD_ID: '2' });
    expect(view()).toEqual({ missing: [] });
  });

  it('says a stored value that no longer decrypts is unread, not missing', () => {
    fs.writeFileSync(store(), JSON.stringify({ vars: { CLIENT_ID: '1' }, encrypted: { DISCORD_TOKEN: 'v2:00:00:00' } }));
    expect(view()).toEqual({ missing: ['GUILD_ID'], unread: `the stored value of DISCORD_TOKEN ${LOST}` });
  });

  it('says it for an optional value too, and for one the Env screen has no row of its own for', () => {
    fs.writeFileSync(store(), JSON.stringify({ vars: { CLIENT_ID: '1', GUILD_ID: '2' }, encrypted: { NOTE: 'v2:00:00:00', OTHER: 'v2:00:00:00' } }));
    expect(view()).toEqual({ missing: ['DISCORD_TOKEN'], unread: `the stored value of NOTE and OTHER ${LOST}` });
  });

  it('is unread while the clone has no index, with or without files', () => {
    const part = { missing: [], unread: "the bot's source is not complete on this machine" };
    fs.rmSync(path.join(h.repo, '.git', 'index'));
    expect(view()).toEqual(part);
    fs.rmSync(path.join(h.repo, 'docker-compose.yml'));
    expect(view()).toEqual(part);
  });

  it('takes the values from the app service of the deployed compose, and the source compose only when nothing is deployed', () => {
    envManager.setEnvVars('b1', { DISCORD_TOKEN: 't', CLIENT_ID: '1' });
    const deployed = (env: string) => view(undefined, `services:\n  bot:\n    environment:\n${env}  worker:\n    environment:\n      REGION: us\n`);
    expect(view()).toEqual({ missing: ['GUILD_ID'] });
    expect(deployed('      - GUILD_ID=5\n      - REGION\n')).toEqual({ missing: ['REGION'] });
    expect(deployed('      GUILD_ID: 5\n')).toEqual({ missing: ['REGION'] });
    expect(view(undefined, 'services: [\n')).toEqual({ missing: [], unread: "the bot's deployed compose file could not be read" });
  });

  it('counts a value that only another service has for its own key', () => {
    envManager.setEnvVars('b1', { DISCORD_TOKEN: 't', CLIENT_ID: '1', GUILD_ID: '2' });
    compose(`${COMPOSE}  worker:\n    environment:\n      WORKER_NAME: w  # required\n`);
    expect(view()).toEqual({ missing: [] });
    const own = (value: string) => view(undefined, `services:\n  bot:\n    environment:\n      REGION: eu\n      WORKER_NAME: '${value}'\n`);
    expect(own('')).toEqual({ missing: ['WORKER_NAME'] });
    expect(own('mine')).toEqual({ missing: [] });
  });

  it('names a value that no longer decrypts beside a source that is not complete', () => {
    fs.writeFileSync(store(), JSON.stringify({ vars: {}, encrypted: { DISCORD_TOKEN: 'v2:00:00:00' } }));
    fs.rmSync(path.join(h.repo, '.git', 'index'));
    expect(view()).toEqual({ missing: [], unread: `the stored value of DISCORD_TOKEN ${LOST}; the bot's source is not complete on this machine` });
  });

  it('says that it does not work out a $ reference, but for one to the key itself', () => {
    fs.writeFileSync(path.join(h.repo, '.env.example'), '# required\nZONE=\n');
    envManager.setEnvVars('b1', { DISCORD_TOKEN: 't', CLIENT_ID: '1', GUILD_ID: '2' });
    const zone = (value: string) => view(undefined, `services:\n  bot:\n    environment:\n      REGION: eu\n      ZONE: '${value}'\n`);
    compose(`${COMPOSE}      ZONE: ${'$'}{OTHER}\n`);
    const open = { missing: [], unread: "the compose file sets ZONE with a $ reference, which the manager does not work out" };
    expect(view()).toEqual(open);
    expect(zone('here')).toEqual({ missing: [] });
    expect(zone('$OTHER')).toEqual(open);
    expect(zone('a$OTHER')).toEqual(open);
    expect(zone('a$$b')).toEqual({ missing: [] });
    expect(zone('$ZONE')).toEqual({ missing: ['ZONE'] });
    expect(zone('${ZONE}')).toEqual({ missing: ['ZONE'] });
    expect(zone('${ZONE:-}')).toEqual({ missing: ['ZONE'] });
    expect(zone('${ZONE-}')).toEqual({ missing: ['ZONE'] });
    for (const value of ['${ZONE:-home}', '${ZONE:-${OTHER}}', '${OTHER-home}', '${OTHER:-}', '${ZONE:?fill it in}']) expect(zone(value), value).toEqual(open);
  });

  it('is unread for a damaged env store', () => {
    fs.writeFileSync(store(), '{ broken');
    expect(view()).toEqual({ missing: [], unread: "the bot's env store could not be read" });
  });

  it('is unread for a source that is not there, a compose that does not parse and an unreadable .env.example', () => {
    const files = { missing: [], unread: "the files of the bot's source could not be read" };
    compose('services:\n  bot: [\n');
    expect(view()).toEqual(files);
    compose(COMPOSE);
    fs.mkdirSync(path.join(h.repo, '.env.example'));
    expect(view()).toEqual(files);
    fs.rmSync(h.repo, { recursive: true, force: true });
    const gone = { missing: [], unread: "the bot's source is not on this machine" };
    expect(view()).toEqual(gone);
    expect(requiredEnvView(null, null, 'b1')).toEqual(gone);
  });

  it('scans the source once while it is unchanged, and again after a change', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const scans = () => log.mock.calls.filter(([t]) => String(t).startsWith('[Detection]')).length;
    compose(`${COMPOSE}      SCANNED: ''\n`);
    view();
    envManager.setEnvVars('b1', { CLIENT_ID: '1' });
    expect([...view().missing].sort()).toEqual(['DISCORD_TOKEN', 'GUILD_ID']);
    expect(scans()).toBe(1);
    compose(`${COMPOSE}      ADDED: ''  # required\n`);
    expect(view().missing).toContain('ADDED');
    expect(scans()).toBe(2);
    log.mockRestore();
  });

  it('follows the conditions of a row as the Env screen does', () => {
    const f = (key: string, over: object) => ({ key, displayLabel: key, description: '', defaultValue: '', required: false, source: 'config', sensitive: false, autoWired: false, ...over });
    envManager.setEnvVars('b1', { DISCORD_TOKEN: 't', CLIENT_ID: '1', GUILD_ID: '2' });
    h.fields = [
      f('MODE', { defaultValue: 'db', unsetValue: 'file' }),
      f('URL', { requiredWhen: { key: 'MODE', equals: 'db' } }),
      f('FOLDER', { required: true, showWhen: { key: 'MODE', equals: ['file', 'both'] } }),
      f('SITE', { required: true, inactive: 'Not used here.' }),
    ];
    compose(`${COMPOSE}# fields\n`);
    expect(view('fields').missing).toEqual(['FOLDER']);
    envManager.setEnvVars('b1', { MODE: 'db' });
    expect(view('fields').missing).toEqual(['URL']);
  });
});

describe('NM191: GET fleet-replica', () => {
  it('carries the names on a copy and no stored value', async () => {
    envManager.setEnvVars('b1', { DISCORD_TOKEN: 'tok-secret', CLIENT_ID: '1' });
    const r = await get('/:id/fleet-replica');
    expect(r.body.requiredEnv).toEqual({ missing: ['GUILD_ID'] });
    expect(JSON.stringify(r.body)).not.toContain('tok-secret');
  });

  it('has no such field on a main or on a bot without a copy', async () => {
    h.bot.fleetDb = { containerName: 'c' };
    expect((await get('/:id/fleet-replica')).body).not.toHaveProperty('requiredEnv');
    delete h.bot.fleetDb;
    delete h.bot.fleetDbReplica;
    expect((await get('/:id/fleet-replica')).body).not.toHaveProperty('requiredEnv');
  });

  it('reads the deployed compose', async () => {
    envManager.setEnvVars('b1', { DISCORD_TOKEN: 't', CLIENT_ID: '1' });
    const file = path.join(getBotDir('b1'), 'docker-compose.yml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'services:\n  bot:\n    environment:\n      GUILD_ID: 5\n');
    const r = await get('/:id/fleet-replica');
    fs.rmSync(file);
    expect(r.body.requiredEnv).toEqual({ missing: ['REGION'] });
  });

  it("still answers the copy's status when the variables can't be read", async () => {
    h.modeError = 'no mode';
    const r = await get('/:id/fleet-replica');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, replica: { present: true }, requiredEnv: { missing: [], unread: "the manager could not read the bot's variables (no mode)" } });
  });

  it('GET env still lists the rows with their isSet', async () => {
    envManager.setEnvVars('b1', { CLIENT_ID: '1' });
    const vars = (await get('/:id/env')).body.vars as Array<{ key: string; isSet: boolean; required: boolean }>;
    expect(vars.find((v) => v.key === 'CLIENT_ID')).toMatchObject({ isSet: true, required: true });
    expect(vars.find((v) => v.key === 'GUILD_ID')).toMatchObject({ isSet: false, required: true });
  });
});
