import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseDocument } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as pcs from '../../src/templates/pcsProcessing';
import { addConfigFileBinds, prepareDockerBotFiles, setDeclaredBindModes } from '../../src/templates/pcsProcessing';

const BODY = 'a: 1\n';

let tmp: string;
const saved = { DATA_ROOT: process.env.DATA_ROOT, DATA_DIR: process.env.DATA_DIR };
const fwd = (p: string) => p.replace(/\\/g, '/');
const svcs = (content: string): Record<string, any> => (parseDocument(content).toJSON() as any).services;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't-writable-'));
  process.env.DATA_ROOT = fwd(path.join(tmp, 'DATA'));
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const declaredCompose = [
  'services:',
  '  app:',
  '    image: x',
  '    volumes:',
  '      - /host/bot/ro.yml:/app/ro.yml:ro',
  '      - /host/bot/plain.yml:/app/plain.yml',
  '      - /host/bot/rw.yml:/app/rw.yml:rw',
  '      - type: bind',
  '        source: /host/bot/obj.yml',
  '        target: /app/obj.yml',
  '      - type: bind',
  '        source: /host/bot/objro.yml',
  '        target: /app/objro.yml',
  '        read_only: true',
  '',
].join('\n');
const ALL = ['/app/ro.yml', '/app/plain.yml', '/app/rw.yml', '/app/obj.yml', '/app/objro.yml'];

describe('T-WRITABLE platform mode: a declared bind with Writable unset keeps the repo mode', () => {
  it('every declared bind keeps the mode the repo compose gives it, and the compose text is left as written', () => {
    const out = setDeclaredBindModes(declaredCompose, ALL.map(p => ({ path: p })));
    expect(out).toBe(declaredCompose);
  });

  it('readOnly false makes a declared :ro bind writable; readOnly true makes a writable one :ro', () => {
    const v = svcs(setDeclaredBindModes(declaredCompose, [
      { path: '/app/ro.yml', readOnly: false }, { path: '/app/plain.yml', readOnly: true },
      { path: '/app/obj.yml', readOnly: true }, { path: '/app/objro.yml', readOnly: false },
    ])).app.volumes;
    expect(v[0]).toBe('/host/bot/ro.yml:/app/ro.yml');
    expect(v[1]).toBe('/host/bot/plain.yml:/app/plain.yml:ro');
    expect(v[2]).toBe('/host/bot/rw.yml:/app/rw.yml:rw');
    expect(v[3].read_only).toBe(true);
    expect(v[4].read_only).toBe(false);
  });
});

describe('T-WRITABLE docker mode: a declared bind with Writable unset keeps the repo mode', () => {
  const run = (files: Array<{ path: string; readOnly?: boolean }>) =>
    svcs(prepareDockerBotFiles(declaredCompose, path.join(tmp, 'bot'), '/host/bot', null,
      files.map(f => ({ ...f, body: BODY })), () => {})).app.volumes;

  it('string binds (:ro, plain, :rw) and object binds (with and without read_only) are untouched', () => {
    const v = run(ALL.map(p => ({ path: p })));
    expect(v[0]).toBe('/host/bot/ro.yml:/app/ro.yml:ro');
    expect(v[1]).toBe('/host/bot/plain.yml:/app/plain.yml');
    expect(v[2]).toBe('/host/bot/rw.yml:/app/rw.yml:rw');
    expect('read_only' in v[3]).toBe(false);
    expect(v[4].read_only).toBe(true);
  });

  it('an explicit choice still wins on a declared bind', () => {
    const v = run([{ path: '/app/ro.yml', readOnly: false }, { path: '/app/plain.yml', readOnly: true }]);
    expect(v[0]).toBe('/host/bot/ro.yml:/app/ro.yml');
    expect(v[1]).toBe('/host/bot/plain.yml:/app/plain.yml:ro');
  });

  it('a bind the manager adds for a file with Writable unset is read-only', () => {
    const v = svcs(prepareDockerBotFiles('services:\n  app:\n    image: x\n', path.join(tmp, 'bot'), '/host/bot', null,
      [{ path: '/app/new.json', body: '{}' }], () => {})).app.volumes;
    expect(v.find((b: any) => b.target === '/app/new.json')?.read_only).toBe(true);
  });
});

describe('T-WRITABLE platform mode: a bind the manager adds', () => {
  it('a file with Writable unset is mounted read-only', () => {
    const v = svcs(addConfigFileBinds('services:\n  app:\n    image: x\n', 'app1', [{ path: '/app/new.json' }], () => {})).app.volumes;
    expect(v.find((b: any) => b.target === '/app/new.json')?.read_only).toBe(true);
  });
});

describe('T-WRITABLE the store keeps an unset Writable unset', () => {
  const load = async () => {
    process.env.DATA_DIR = path.join(tmp, 'mgr');
    vi.resetModules();
    return import('../../src/config/configFileManager');
  };

  it('a file saved without readOnly is stored and read back without it; true and false stay as given', async () => {
    const cfm = await load();
    cfm.setConfigFiles('tw1', [
      { path: '/app/a.yml', body: BODY },
      { path: '/app/b.yml', body: BODY, readOnly: false },
      { path: '/app/c.yml', body: BODY, readOnly: true },
    ]);
    const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'mgr', 'bots', 'tw1', 'env', 'configFiles.json'), 'utf8'));
    expect('readOnly' in raw.files[0]).toBe(false);
    const got = cfm.getConfigFiles('tw1');
    expect(got.map(f => f.readOnly)).toEqual([undefined, false, true]);
  });

  it('the mount key of an unset file differs from an explicit read-only one, so a change is seen as a mount change', async () => {
    const cfm = await load();
    expect(cfm.mountKey({ path: '/app/a.yml' })).not.toBe(cfm.mountKey({ path: '/app/a.yml', readOnly: true }));
    expect(cfm.mountKey({ path: '/app/a.yml' })).not.toBe(cfm.mountKey({ path: '/app/a.yml', readOnly: false }));
  });

  it('the config list leaves an unset row unset and gives the repo compose mode of its path', async () => {
    const cfm = await load();
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'conf'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docker-compose.yml'),
      'services:\n  app:\n    image: x\n    volumes:\n      - ./conf/a.yml:/app/a.yml\n      - ./conf/b.yml:/app/b.yml:ro\n      - ./conf/c.yml:/app/c.yml\n');
    for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(repo, 'conf', `${n}.yml`), BODY);
    cfm.setConfigFiles('tw2', [{ path: '/app/c.yml', body: BODY }, { path: '/app/d.yml', body: BODY }]);
    const envList = await import('../../src/env/envList');
    const list = envList.buildBotConfigList(repo, 'tw2');
    const row = (p: string) => list.find(f => f.path === p) as any;
    expect(row('/app/a.yml').readOnly).toBeUndefined();
    expect(row('/app/a.yml').repoReadOnly).toBe(false);
    expect(row('/app/b.yml').repoReadOnly).toBe(true);
    expect(row('/app/c.yml').readOnly).toBeUndefined();
    expect(row('/app/c.yml').repoReadOnly).toBe(false);
    expect(row('/app/d.yml').readOnly).toBeUndefined();
    expect(row('/app/d.yml').repoReadOnly).toBeUndefined();
  });

  it('the repo mode comes from the compose the build uses, a prod variant included', async () => {
    const cfm = await load();
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'docker-compose.prod.yml'),
      'services:\n  app:\n    image: x\n    volumes:\n      - ./config.yml:/app/config.yml\n');
    cfm.setConfigFiles('tw3', [{ path: '/app/config.yml', body: BODY }]);
    const envList = await import('../../src/env/envList');
    const row = envList.buildBotConfigList(repo, 'tw3').find(f => f.path === '/app/config.yml') as any;
    expect(row.readOnly).toBeUndefined();
    expect(row.repoReadOnly).toBe(false);
  });

  it('the repo mode is unknown when two binds at one path disagree', () => {
    const mode = (pcs as any).declaredBindReadOnly as ((c: string, t: string) => boolean | undefined) | undefined;
    expect(typeof mode).toBe('function');
    const c = 'services:\n  a:\n    volumes:\n      - ./x.yml:/app/x.yml\n  b:\n    volumes:\n      - ./x.yml:/app/x.yml:ro\n';
    expect(mode!(c, '/app/x.yml')).toBeUndefined();
    expect(mode!(c, '/app/none.yml')).toBeUndefined();
    expect(mode!('services:\n  a:\n    volumes:\n      - type: bind\n        source: ./x.yml\n        target: /app/x.yml\n        read_only: true\n', '/app/x.yml')).toBe(true);
  });
});
