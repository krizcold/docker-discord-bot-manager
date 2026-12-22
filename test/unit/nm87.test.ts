import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm87-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir,
    repo: nodePath.join(dir, 'repo'),
    head: 'a'.repeat(40),
    url: '',
    volumes: new Map<string, 'exists' | 'unknown'>(),
    missingContainers: new Set<string>(),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const answer = (args: string[]): string => {
    const line = args.join(' ');
    if (line.startsWith('image inspect')) throw Object.assign(new Error('No such image'), { stderr: 'No such image' });
    if (line.startsWith('container inspect') && h.missingContainers.has(args[args.length - 1])) throw Object.assign(new Error('No such container'), { stderr: 'Error: No such container' });
    if (line.startsWith('volume')) {
      const state = h.volumes.get(args[args.length - 1]);
      if (state === 'exists') return '[]';
      const text = state === 'unknown' ? 'Cannot connect to the Docker daemon' : 'No such volume';
      throw Object.assign(new Error(text), { stderr: text });
    }
    return '';
  };
  const execFileSync = (_f: string, args: string[]) => answer(args);
  const execFile = (_f: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    try { done(null, { stdout: answer(args), stderr: '' }); } catch (e) { done(e); }
  };
  const execSync = () => '';
  const exec = (cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (cmd.startsWith('docker inspect')) done(new Error('Error: No such object'));
    else if (cmd.startsWith('docker rm')) done(new Error('Error: No such container'));
    else done(null, { stdout: '', stderr: '' });
  };
  const mod = { ...real, exec, execFile, execFileSync, execSync };
  return { ...mod, default: mod };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  pullImage: async () => {},
  buildImage: async () => {},
  composeUp: async () => {},
  composeDown: async () => {},
  verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
  listBotContainers: async () => [],
  listContainersByBotId: async () => [],
  listPublishedHostPorts: () => new Map(),
  listProjectBotIds: async () => [],
  checkDockerConnection: async () => true,
  imageState: async () => 'absent',
}));
vi.mock('../../src/webui/dbProbe', () => ({ probeDatabaseUrl: async () => ({ ok: false, error: 'could not translate host name' }) }));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('simple-git', () => {
  const make = () => {
    const client: any = {
      env: () => client,
      log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }),
      revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'),
      raw: async () => '',
    };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/source/sourceManager')>()),
  getSource: (id: string) => ({ id, url: h.url, sourceType: 'git', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
  getSourceRepoPath: () => h.repo,
  readSourceHead: async () => h.head,
}));

import * as fs from 'fs';
import * as path from 'path';
import * as YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { findAppCapabilities } from '../../src/config/appCapabilities';
import { buildBotEnvList, buildWizardEnvList } from '../../src/env/envList';
import { detectBotType } from '../../src/detection';
import { createBotRoutes, createValidationRoutes } from '../../src/webui/routes/bots';
import { deleteBot } from '../../src/cli/tui/api';
import { deleteDoneText } from '../../src/cli/tui/botdelete';
import { dispatch } from '../../src/cli/commands';

const WITH_DB = 'https://example.invalid/fake/super-modular-discord-bot';
const PLAIN = 'https://example.invalid/o/other-bot';
const VOLUME = 'mybot-fleet-postgres-data';

const routes: any[] = [createBotRoutes({ clients: new Set() } as any), createValidationRoutes()].flatMap((r: any) => r.stack);
const call = async (method: string, routePath: string, req: { params?: any; query?: any; body?: any } = {}) => {
  const layer = routes.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: {}, query: {}, body: {}, ...req }, res);
  return { status: res.statusCode, body: res.body };
};
const create = async (envVars?: Record<string, string>, displayName = 'My Bot'): Promise<string> => {
  const r = await call('post', '/', { body: { sourceId: 's1', displayName, ...(envVars ? { envVars } : {}) } });
  expect(r.body.success, JSON.stringify(r.body)).toBe(true);
  return r.body.bot.id;
};
const compose = (id: string): any => YAML.parse(fs.readFileSync(path.join(h.dir, 'bots', id, 'docker-compose.yml'), 'utf-8'));
const databaseServices = (id: string) => Object.values<any>(compose(id).services).filter(s => String(s.image).includes('postgres'));

beforeEach(() => {
  h.url = WITH_DB;
  h.volumes.clear();
  h.missingContainers.clear();
  for (const d of ['bots', 'repo', 'backups', 'vault.json', 'instances.json']) fs.rmSync(path.join(h.dir, d), { recursive: true, force: true });
  fs.mkdirSync(h.repo, { recursive: true });
  fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n');
  fs.writeFileSync(path.join(h.repo, 'Dockerfile'), 'FROM node:20\n');
});
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('NM87 a: a new install of an app with a managed database gets that database', () => {
  it('a create that names no backend stores postgres, with no URL', async () => {
    const id = await create();
    expect(envManager.getEnvVars(id)).toEqual({ DATA_BACKEND: 'postgres' });
    expect(containerManager.getBot(id)?.envVars).toEqual({ DATA_BACKEND: 'postgres' });
  });

  it.each(['buildBot', 'startBot'] as const)('the first %s makes the database', async (lane) => {
    const id = await create();
    const res = await containerManager[lane](id);
    expect(res.success, res.error).toBe(true);
    expect(containerManager.getBot(id)?.fleetDb).toMatchObject({ containerName: 'mybot-fleet-postgres', volume: VOLUME });
    expect(databaseServices(id)).toHaveLength(1);
    expect(envManager.getEnvVars(id).DATA_BACKEND_URL).toMatch(/^postgresql:\/\/smdb:[^@]+@mybot-fleet-postgres:5432\/smdb$/);
    const app = Object.values<any>(compose(id).services).find(s => !String(s.image).includes('postgres'));
    expect(JSON.stringify(app.environment)).toMatch(/DATA_BACKEND["=:]+postgres/);
  });

  it('files, chosen at the create or saved by the form after it, make no database', async () => {
    const chosen = await create({ DATA_BACKEND: 'file' });
    expect(envManager.getEnvVars(chosen).DATA_BACKEND).toBe('file');
    const saved = await create(undefined, 'Second');
    expect((await call('put', '/:id/env', { params: { id: saved }, body: { vars: { DATA_BACKEND: 'file' } } })).status).toBe(200);
    for (const id of [chosen, saved]) {
      expect((await containerManager.buildBot(id)).success).toBe(true);
      expect(containerManager.getBot(id)?.fleetDb).toBeUndefined();
      expect(databaseServices(id)).toEqual([]);
    }
  });

  it('an app with no such capability is unchanged', async () => {
    h.url = PLAIN;
    const id = await create({ TOKEN: 'abc' });
    expect(envManager.getEnvVars(id)).toEqual({ TOKEN: 'abc' });
    expect((await containerManager.buildBot(id)).success).toBe(true);
    expect(databaseServices(id)).toEqual([]);
    expect(await create(undefined, 'Third').then(i => envManager.getEnvVars(i))).toEqual({});
  });

  it('the form starts on postgres with a blank URL and says what each choice means', () => {
    const vars = buildWizardEnvList(h.repo, { sourceUrl: WITH_DB }).vars;
    const backend = vars.find(v => v.key === 'DATA_BACKEND')!;
    expect(backend.defaultValue).toBe('postgres');
    expect(backend.options).toEqual([{ value: 'postgres' }, { value: 'file' }]);
    expect(backend.description).toMatch(/hourly backups/);
    expect(vars.find(v => v.key === 'DATA_BACKEND_URL')!.defaultValue).toBe('');
    const texts = vars.map(v => `${v.description} ${v.groupHelp ?? ''}`).join(' ');
    expect(texts).not.toMatch(/needs no changes here|\(the default\)/);
  });

  it('the env editor of a bot with no stored backend shows file, which is what it runs on', async () => {
    const id = await create();
    const shown = () => buildBotEnvList(h.repo, id, undefined, WITH_DB).find(v => v.key === 'DATA_BACKEND')!;
    expect(shown()).toMatchObject({ value: 'postgres', isSet: true });
    envManager.deleteEnvVar(id, 'DATA_BACKEND');
    expect(shown()).toMatchObject({ value: 'file', isSet: false });
  });
});

describe('NM87 b: the dev list is a field of the form', () => {
  it('comes from the record, outside the Fleet group, and says who a dev is and what else a dev needs', () => {
    expect(findAppCapabilities(WITH_DB)!.wizardFields!.some(f => f.key === 'DEVS')).toBe(true);
    const devs = buildWizardEnvList(h.repo, { sourceUrl: WITH_DB }).vars.find(v => v.key === 'DEVS')!;
    expect(devs).toMatchObject({ list: true, required: false, sensitive: false, defaultValue: '' });
    expect(devs.group).toBeUndefined();
    expect(devs.advanced).toBeUndefined();
    expect(devs.description).toMatch(/Discord user ids/);
    expect(devs.description).toMatch(/update the bot/);
    expect(devs.description).toMatch(/Administrator/);
    expect(buildWizardEnvList(h.repo, { sourceUrl: PLAIN }).vars.some(v => v.key === 'DEVS')).toBe(false);
  });
});

describe('NM87 c: a kept database is named, with the way back to it', () => {
  const built = async (): Promise<string> => {
    const id = await create();
    expect((await containerManager.buildBot(id)).success).toBe(true);
    h.volumes.set(VOLUME, 'exists');
    return id;
  };
  const remove = (id: string, query: Record<string, string> = {}) => call('delete', '/:id', { params: { id }, query });

  it('a default Delete names the volume, and Load envs under the same name opens it again', async () => {
    const id = await built();
    const url = envManager.getEnvVars(id).DATA_BACKEND_URL;
    const r = await remove(id);
    expect(r.body).toMatchObject({ success: true, vaulted: true, dbVolumeKept: { volume: VOLUME, confirmed: true, loadEnvs: true } });
    const rec = await call('get', '/recover-envs', { query: { name: 'My Bot', sourceId: 's1' } });
    const envs = Object.fromEntries(rec.body.envs.map((e: any) => [e.key, e.value]));
    expect(envs).toMatchObject({ DATA_BACKEND: 'postgres', DATA_BACKEND_URL: url });
    const again = await create(envs);
    expect((await containerManager.buildBot(again)).success).toBe(true);
    expect(containerManager.getBot(again)?.fleetDb?.volume).toBe(VOLUME);
  });

  it('without the env values, or with a volume of another name, Load envs is not promised', async () => {
    expect((await remove(await built(), { keepEnv: 'false' })).body.dbVolumeKept).toEqual({ volume: VOLUME, confirmed: true, loadEnvs: false });
    h.volumes.clear();
    const id = await built();
    const file = path.join(h.dir, 'instances.json');
    const reg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    reg.instances[id].fleetDb.volume = `${VOLUME}-20261001`;
    fs.writeFileSync(file, JSON.stringify(reg));
    h.volumes.set(`${VOLUME}-20261001`, 'exists');
    expect((await remove(id)).body.dbVolumeKept).toEqual({ volume: `${VOLUME}-20261001`, confirmed: true, loadEnvs: false });
  });

  it('a silent Docker is unconfirmed, and a volume that is not there is not named', async () => {
    const id = await built();
    h.volumes.set(VOLUME, 'unknown');
    expect((await remove(id)).body.dbVolumeKept).toMatchObject({ volume: VOLUME, confirmed: false });
    h.volumes.clear();
    const none = await create();
    expect((await containerManager.buildBot(none)).success).toBe(true);
    expect('dbVolumeKept' in (await remove(none)).body).toBe(false);
  });

  it('the terminal and dbm print the same words', async () => {
    const cases: Array<[Record<string, unknown>, boolean, RegExp]> = [
      [{ volume: VOLUME, confirmed: true, loadEnvs: true }, true, /Its database stays in the Docker volume mybot-fleet-postgres-data\. To use it again, .*same name.*Ctrl\+L \(Load envs\)/],
      [{ volume: VOLUME, confirmed: true, loadEnvs: false }, false, /stays in the Docker volume mybot-fleet-postgres-data; this delete did not keep the database password$/],
      [{ volume: VOLUME, confirmed: true, loadEnvs: false }, true, /stays in the Docker volume mybot-fleet-postgres-data; a new install does not open it by itself/],
      [{ volume: VOLUME, confirmed: false, loadEnvs: true }, true, /can't confirm that its database volume mybot-fleet-postgres-data is still there: Docker did not answer/i],
    ];
    for (const [dbVolumeKept, keepEnv, text] of cases) {
      const body = { success: true, vaulted: keepEnv, envDeleted: !keepEnv, dbVolumeKept };
      const client: any = { request: async () => ({ ok: true, status: 200, body }) };
      const answer = await deleteBot(client, 'b1', true, keepEnv, []);
      const shown = deleteDoneText((answer as any).value, true, keepEnv);
      expect(shown).toMatch(text);
      const out: string[] = [];
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as any);
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out.push(String(s)); return true; }) as any);
      const tty = process.stdout.isTTY;
      process.stdout.isTTY = true;
      try {
        await dispatch(client, ['bots', 'delete', 'b1'], keepEnv ? {} : { 'no-keep-env': true }).catch(() => {});
      } finally {
        process.stdout.isTTY = tty;
        exit.mockRestore();
        write.mockRestore();
      }
      expect(out.join('')).toBe(`${shown}\n`);
    }
  });

  it('the build of a reinstall gives the way back before it speaks of removing the volume', async () => {
    const id = await create();
    h.volumes.set(VOLUME, 'exists');
    const res = await containerManager.buildBot(id);
    expect(res.success).toBe(false);
    const text = String(res.error);
    expect(text).toContain(`${VOLUME} already exists`);
    expect(text).toMatch(/E Env, go to DATA_BACKEND_URL, press Tab to move from the name to its value \(the bottom line then shows Ctrl\+P Vault\), press Ctrl\+P/);
    expect(text).toMatch(/Ctrl\+L \(Load envs\)/);
    expect(text).toMatch(/Save.*answer Y.*B Build/);
    expect(text.indexOf('Load envs')).toBeLessThan(text.search(/remove the volume/i));
    expect(envManager.getEnvVars(id).DATA_BACKEND_URL).toBeUndefined();
  });
});

describe('NM87 c: Load envs after a reinstall that failed', () => {
  const recovered = async () => {
    const rec = await call('get', '/recover-envs', { query: { name: 'My Bot', sourceId: 's1' } });
    return Object.fromEntries(rec.body.envs.map((e: any) => [e.key, e.value])) as Record<string, string>;
  };
  const removed = async (id: string) => expect((await call('delete', '/:id', { params: { id } })).body.success).toBe(true);
  const deletedWithDatabase = async (): Promise<string> => {
    const id = await create();
    expect((await containerManager.buildBot(id)).success).toBe(true);
    h.volumes.set(VOLUME, 'exists');
    const url = envManager.getEnvVars(id).DATA_BACKEND_URL;
    await removed(id);
    return url;
  };

  it('still finds the Database URL of the first install, and the build opens that volume', async () => {
    const url = await deletedWithDatabase();
    const failed = await create({ PREFIX: '?' });
    expect((await containerManager.buildBot(failed)).success).toBe(false);
    await removed(failed);
    const envs = await recovered();
    expect(envs).toEqual({ DATA_BACKEND: 'postgres', DATA_BACKEND_URL: url, PREFIX: '?' });
    const again = await create(envs);
    expect((await containerManager.buildBot(again)).success).toBe(true);
    expect(containerManager.getBot(again)?.fleetDb?.volume).toBe(VOLUME);
  });

  it('a Delete that keeps no env values still points to Load envs when an earlier one vaulted the Database URL', async () => {
    const url = await deletedWithDatabase();
    const again = await create(await recovered());
    expect((await containerManager.buildBot(again)).success).toBe(true);
    const r = await call('delete', '/:id', { params: { id: again }, query: { keepEnv: 'false' } });
    expect(r.body).toMatchObject({ vaulted: false, dbVolumeKept: { volume: VOLUME, confirmed: true, loadEnvs: true } });
    expect((await recovered()).DATA_BACKEND_URL).toBe(url);
  });

  it('a vaulted Database URL with the password of an earlier volume is not promised to open the new one', async () => {
    await deletedWithDatabase();
    h.volumes.clear();
    const fresh = await create();
    expect((await containerManager.buildBot(fresh)).success).toBe(true);
    h.volumes.set(VOLUME, 'exists');
    const r = await call('delete', '/:id', { params: { id: fresh }, query: { keepEnv: 'false' } });
    expect(r.body.dbVolumeKept).toEqual({ volume: VOLUME, confirmed: true, loadEnvs: false });
  });

  it('a later install that kept its data in files gets no old Database URL', async () => {
    await deletedWithDatabase();
    await removed(await create({ DATA_BACKEND: 'file' }));
    expect(await recovered()).toEqual({ DATA_BACKEND: 'file' });
  });

  it('an older URL of another database is not taken', async () => {
    await removed(await create({ DATA_BACKEND_URL: 'postgresql://u:p@db.invalid:5432/x' }));
    await removed(await create());
    expect(await recovered()).toEqual({ DATA_BACKEND: 'postgres' });
  });

  it("the env editor's test says the bot's own database is not running before a build, and tests any other", async () => {
    const id = await create();
    const check = async (host: string) => (await call('post', '/:id/validate-db', { params: { id }, body: { url: `postgresql://smdb:pw@${host}:5432/smdb` } })).body;
    h.missingContainers.add('mybot-fleet-postgres');
    const own = await check('mybot-fleet-postgres');
    expect(own).toMatchObject({ success: true, ok: false, notTested: true });
    expect(own.error).toMatch(/not running.*Build/);
    expect((await check('db.invalid')).notTested).toBeUndefined();
    h.missingContainers.clear();
    expect((await check('mybot-fleet-postgres')).notTested).toBeUndefined();
  });
});

describe('NM87 d: the source scan leaves tests and tools out', () => {
  const put = (file: string, name: string) => {
    const p = path.join(h.repo, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `const v = process.env.${name};\n`);
  };

  it('names read only there are not listed; a name the app reads stays', () => {
    put('test/unit/a.ts', 'IN_TEST');
    put('tests/a.py.js', 'IN_TESTS');
    put('src/__tests__/a.ts', 'IN_JEST');
    put('src/a.test.ts', 'IN_TEST_FILE');
    put('src/a.spec.js', 'IN_SPEC_FILE');
    put('mutation/run.mjs', '__STRYKER_ACTIVE_MUTANT__');
    put('test/mutation/run.mjs', 'SMDB_MUTATION_INCLUDE');
    put('node_modules/x/a.js', 'IN_MODULES');
    put('dist/a.js', 'IN_DIST');
    put('test/unit/b.ts', 'REAL_KEY');
    put('src/index.ts', 'REAL_KEY');
    put('src/latest.ts', 'LATEST_KEY');
    put('src/graphql/mutation/createTicket.ts', 'TICKET_API_KEY');
    const listed = buildWizardEnvList(h.repo, { scanSource: true }).vars.filter(v => v.source === 'source').map(v => v.key).sort();
    expect(listed).toEqual(['LATEST_KEY', 'REAL_KEY', 'TICKET_API_KEY']);
  });

  it('a token named only by a test is not taken for the bot token', () => {
    put('test/a.ts', 'FAKE_TOKEN');
    expect(detectBotType(h.repo).tokenVarDetected).toBe(false);
  });
});
