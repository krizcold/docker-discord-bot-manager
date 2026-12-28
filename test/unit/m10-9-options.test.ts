import * as fs from 'fs';
import * as path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-9-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, broadcasts: [] as Array<{ type: string; data: any }> };
});

vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_w: unknown, type: string, data: any) => { h.broadcasts.push({ type, data }); } }));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));

const optionsFile = path.join(h.dir, 'terminal-options.json');
const registryFile = path.join(h.dir, 'instances.json');
const DEFAULTS = { colours: 'on', borders: 'lines', spacing: 'roomy', pasting: 'mouse', newScreen: 'off' };
const bot = (id: string) => ({
  id, sanitizedName: id, displayName: id, titleName: id, status: 'stopped',
  sourceType: 'docker-image', imageRef: 'img:1', envVars: {}, lastBuiltCommit: null,
  createdAt: '2026-10-25T00:00:00.000Z', updatedAt: '2026-10-25T00:00:00.000Z',
});

/** The modules loaded anew, as after a manager restart, and requests that pass the whole router of each. */
const load = async () => {
  vi.resetModules();
  const containerManager = await import('../../src/docker/containerManager');
  const wss = { clients: new Set() } as any;
  const managerRouter = (await import('../../src/webui/routes/manager')).createManagerRoutes(wss) as any;
  const botRouter = (await import('../../src/webui/routes/bots')).createBotRoutes(wss) as any;
  const send = (router: any) => (method: 'GET' | 'PUT', url: string, body?: unknown) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const res: any = { statusCode: 200 };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: unknown) => { resolve({ status: res.statusCode, body: JSON.parse(JSON.stringify(b)) }); return res; };
    router({ method, url, body, query: {}, headers: {} }, res, (err: unknown) => reject(err ?? new Error(`no route answered ${method} ${url}`)));
  });
  return { containerManager, manager: send(managerRouter), bots: send(botRouter) };
};
type App = Awaited<ReturnType<typeof load>>;
let app: App;
const options = (over: Record<string, string> = {}) => ({ ...DEFAULTS, ...over });
const read = async (from: App = app) => (await from.manager('GET', '/terminal-options')).body;
const put = (body?: unknown) => app.manager('PUT', '/terminal-options', body);
const choose = (id: string, body?: unknown) => app.bots('PUT', `/${id}/dev-site-choice`, body);
const listed = async (id: string, from: App = app) => (await from.bots('GET', '/')).body.bots.find((b: any) => b.id === id);
/** Makes the atomic write of a file fail: its temp path is a folder that holds something. */
const blockWrite = (file: string) => {
  fs.mkdirSync(`${file}.tmp`);
  fs.writeFileSync(path.join(`${file}.tmp`, 'x'), 'x');
};

beforeEach(async () => {
  for (const f of fs.readdirSync(h.dir)) fs.rmSync(path.join(h.dir, f), { recursive: true, force: true });
  fs.writeFileSync(registryFile, JSON.stringify({ instances: { b1: bot('b1'), b2: bot('b2') } }));
  h.broadcasts.length = 0;
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => {});
  app = await load();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('M10-9 the options of the terminal program', () => {
  it('no file gives the defaults, no problem, and writes nothing', async () => {
    expect(await read()).toMatchObject({ success: true, values: DEFAULTS, problems: [] });
    expect(fs.existsSync(optionsFile)).toBe(false);
  });

  it('serves every option with its allowed values and its default', async () => {
    expect((await read()).options).toEqual([
      { name: 'colours', values: ['on', 'off'], default: 'on' },
      { name: 'borders', values: ['lines', 'ascii'], default: 'lines' },
      { name: 'spacing', values: ['roomy', 'compact'], default: 'roomy' },
      { name: 'pasting', values: ['mouse', 'pause'], default: 'mouse' },
      { name: 'newScreen', values: ['off', 'on'], default: 'off' },
    ]);
  });

  it('every allowed value of every option is saved and read again, also by a manager started anew', async () => {
    for (const row of (await read()).options) {
      for (const value of [...row.values].reverse()) {
        expect(await put({ [row.name]: value })).toMatchObject({ status: 200, body: { success: true, values: { [row.name]: value } } });
        expect((await read()).values[row.name]).toBe(value);
      }
    }
    const change = { colours: 'off', pasting: 'pause', newScreen: 'on' };
    expect(await put(change)).toEqual({ status: 200, body: { success: true, values: options(change) } });
    expect(await put({ borders: 'ascii' })).toEqual({ status: 200, body: { success: true, values: options({ ...change, borders: 'ascii' }) } });
    expect(await read(await load())).toMatchObject({ values: options({ ...change, borders: 'ascii' }), problems: [] });
  });

  it.each([
    ['a text that does not parse', 'not json', DEFAULTS, /^terminal-options\.json is damaged \(.+\), so every option has its default$/],
    ['a list', '[]', DEFAULTS, /damaged \(it holds no object\)/],
    ['an unknown name', '{"borders":"ascii","font":"big"}', options({ borders: 'ascii' }), /there is no option "font"/],
    ['a name every object has', '{"borders":"ascii","constructor":"on"}', options({ borders: 'ascii' }), /there is no option "constructor" \(the options are colours, borders, spacing, pasting, newScreen\)$/],
    ['an unknown value', '{"borders":"ascii","spacing":"huge"}', options({ borders: 'ascii' }), /spacing can be roomy or compact, not "huge", so it has its default, roomy$/],
    ['a value of another type', '{"borders":"ascii","colours":true}', options({ borders: 'ascii' }), /colours can be on or off, not true/],
  ])('a file with %s gives the default for that part, names it, and stays as it is', async (_what, text, values, problem) => {
    fs.writeFileSync(optionsFile, text);
    const answer = await read();
    expect(answer.values).toEqual(values);
    expect(answer.problems).toEqual([expect.stringMatching(problem)]);
    expect(fs.readFileSync(optionsFile, 'utf-8')).toBe(text);
    expect(fs.readdirSync(h.dir).filter(f => f.startsWith('terminal-options'))).toEqual(['terminal-options.json']);
  });

  it('a save over a damaged file keeps a copy of it, says so in the log, and leaves no problem', async () => {
    fs.writeFileSync(optionsFile, '{"borders":"ascii","spacing":"huge"}');
    expect((await put({ colours: 'off' })).body.values).toEqual(options({ borders: 'ascii', colours: 'off' }));
    expect(await read()).toMatchObject({ values: options({ borders: 'ascii', colours: 'off' }), problems: [] });
    const copy = fs.readdirSync(h.dir).find(f => f.startsWith('terminal-options.json.corrupt-'))!;
    expect(fs.readFileSync(path.join(h.dir, copy), 'utf-8')).toBe('{"borders":"ascii","spacing":"huge"}');
    expect(vi.mocked(console.warn).mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[TerminalOptions] ') && l.includes(copy))).toHaveLength(1);
  });

  it.each([
    ['an unknown name', { colours: 'off', font: 'big' }, '"font"'],
    ['an unknown value', { colours: 'off', spacing: 'huge' }, 'spacing can be roomy or compact, not "huge"'],
    ['a value of another type', { colours: false }, 'colours can be on or off, not false'],
    ['no option', {}, 'Send one or more options'],
    ['a list', ['colours'], 'Send one or more options'],
    ['no body', undefined, 'Send one or more options'],
  ])('a save with %s is refused by name, and none of its options is stored', async (_what, change, named) => {
    await put({ borders: 'ascii' });
    const before = fs.readFileSync(optionsFile, 'utf-8');
    const answer = await put(change);
    expect(answer).toMatchObject({ status: 400, body: { success: false } });
    expect(answer.body.error).toContain(named);
    expect(answer.body.error).toContain('Nothing was saved');
    expect(fs.readFileSync(optionsFile, 'utf-8')).toBe(before);
  });

  it('a refused write answers that nothing was saved and leaves the file', async () => {
    await put({ borders: 'ascii' });
    const before = fs.readFileSync(optionsFile, 'utf-8');
    blockWrite(optionsFile);
    const answer = await put({ colours: 'off' });
    expect(answer).toMatchObject({ status: 500, body: { success: false, error: expect.stringMatching(/^The options were not saved: /) } });
    expect(fs.readFileSync(optionsFile, 'utf-8')).toBe(before);
    expect((await read()).values).toEqual(options({ borders: 'ascii' }));
  });

  it('a file that cannot be read is named, and no save writes over it', async () => {
    fs.mkdirSync(optionsFile);
    expect(await read()).toMatchObject({ values: DEFAULTS, problems: [expect.stringContaining('is not a regular file')] });
    expect(await put({ colours: 'off' })).toMatchObject({ status: 500, body: { error: expect.stringMatching(/^The options were not saved: .*is not a regular file/) } });
    expect(fs.statSync(optionsFile).isDirectory()).toBe(true);
  });

  it('a manager that is shutting down refuses a save and still answers a read', async () => {
    app.containerManager.beginShutdown();
    expect(await put({ colours: 'off' })).toEqual({ status: 503, body: { success: false, error: app.containerManager.SHUTDOWN_REFUSAL } });
    expect(fs.existsSync(optionsFile)).toBe(false);
    expect((await read()).values).toEqual(DEFAULTS);
  });
});

describe("M10-9 the choice for a bot's dev site", () => {
  it('is null in the list for a bot without one', async () => {
    expect((await listed('b1')).devSiteChoice).toBeNull();
  });

  it.each(['off', 'none', null] as const)('%s is saved, served and pushed, also after the registry was read anew, and only on that bot', async (choice) => {
    await choose('b1', { choice: choice === 'off' ? 'none' : 'off' });
    h.broadcasts.length = 0;
    expect(await choose('b1', { choice })).toEqual({ status: 200, body: { success: true, devSiteChoice: choice } });
    expect(h.broadcasts).toEqual([{ type: 'bot:updated', data: expect.objectContaining({ id: 'b1', devSiteChoice: choice }) }]);
    const stored = JSON.parse(fs.readFileSync(registryFile, 'utf-8')).instances;
    expect(stored.b1.devSiteChoice).toBe(choice ?? undefined);
    expect(stored.b2).not.toHaveProperty('devSiteChoice');
    for (const from of [app, await load()]) {
      expect((await listed('b1', from)).devSiteChoice).toBe(choice);
      expect((await listed('b2', from)).devSiteChoice).toBeNull();
    }
  });

  it.each([[{ choice: 'on' }], [{ choice: false }], [{}], [undefined]])('%j is refused with 400, and instances.json stays as it is', async (body) => {
    await choose('b1', { choice: 'off' });
    const before = fs.readFileSync(registryFile, 'utf-8');
    h.broadcasts.length = 0;
    expect(await choose('b1', body)).toEqual({ status: 400, body: { success: false, error: 'choice must be "off", "none" or null. Nothing was saved.' } });
    expect(fs.readFileSync(registryFile, 'utf-8')).toBe(before);
    expect(h.broadcasts).toEqual([]);
  });

  it('an unknown bot answers 404', async () => {
    const before = fs.readFileSync(registryFile, 'utf-8');
    expect(await choose('gone', { choice: 'off' })).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
    expect(fs.readFileSync(registryFile, 'utf-8')).toBe(before);
  });

  it('a refused registry write answers its error, pushes nothing, and leaves instances.json', async () => {
    const before = fs.readFileSync(registryFile, 'utf-8');
    blockWrite(registryFile);
    const answer = await choose('b1', { choice: 'off' });
    expect(answer).toMatchObject({ status: 500, body: { success: false, error: expect.stringContaining('instances.json.tmp') } });
    expect(h.broadcasts).toEqual([]);
    expect(fs.readFileSync(registryFile, 'utf-8')).toBe(before);
    expect((await listed('b1')).devSiteChoice).toBeNull();
  });

  it('a registry that cannot be read answers 503 and is not written over', async () => {
    fs.writeFileSync(registryFile, 'not json');
    expect(await choose('b1', { choice: 'off' })).toMatchObject({ status: 503, body: { success: false, broken: true } });
    expect(() => app.containerManager.updateInstanceDevSiteChoice('b1', 'off')).toThrow('nothing was saved');
    expect(fs.readFileSync(registryFile, 'utf-8')).toBe('not json');
  });
});
