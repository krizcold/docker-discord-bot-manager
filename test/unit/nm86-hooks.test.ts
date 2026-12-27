import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM86 tests 9, 10 and the owner's message of 11: what the hooks answer about an Update, and who is told how it ended.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm86-hooks-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    listed: true, fetchGate: null as Promise<void> | null, headUnread: false,
    events: [] as Array<{ type: string; data: any }>, sent: [] as Array<{ text: string; key: string }>, answer: { dm: 'sent' } as Record<string, unknown>, sendGate: null as Promise<void> | null, onVerify: null as null | (() => void),
  };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => h.mode,
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/dockerClient')>();
  const { fake } = await import('./nm72-fake');
  const listing = () => Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service }));
  return {
    ...real,
    verifyComposeProjectRunning: async () => { h.onVerify?.(); return { allRunning: true, problems: [] }; },
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_wss: unknown, type: string, data: any) => { h.events.push({ type, data }); } }));
vi.mock('simple-git', () => {
  const make = () => {
    const client: any = { env: () => client, log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }), revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'), raw: async () => '' };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  const fetchSourceHeld = async () => {
    if (h.fetchGate) await h.fetchGate;
    if (h.fetchError) throw new Error(h.fetchError);
    return { hasUpdates: false, behindBy: 0 };
  };
  return {
    ...real,
    getSource: (id: string) => (h.listed ? { id, url: 'https://github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 } : null),
    getSourceRepoPath: () => h.repo, readSourceHead: async () => (h.headUnread ? null : h.head), fetchSourceHeld,
    fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
    sourceHoldsCommit: async (_id: string, commit: string) => commit === 'a'.repeat(40),
    getCommitsBehind: async () => 2,
  };
});
vi.mock('../../src/instance/backupCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/backupCheck')>()),
  notifyOwner: async (_bot: unknown, text: string, key: string) => {
    h.sent.push({ text, key });
    if (h.sendGate) await h.sendGate;
    return h.answer;
  },
}));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import * as atomicFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as sourceManager from '../../src/source/sourceManager';
import * as updateOutcome from '../../src/instance/updateOutcome';
import * as hooks from '../../src/webui/routes/hooks';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { fake } from './nm72-fake';
import { buildBench } from './nm86-bot';

const { stored, services, reset, writeBot, runningBot } = buildBench(h);

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const TOKEN = 'tok-b1-0123456789';
const LONG = 60_000;
const CHECK = containerManager.UPDATE_CHECK;
const FETCH = (hooks as { UPDATE_FETCH?: { boundMs: number } }).UPDATE_FETCH ?? { boundMs: 0 };
const BOUND = FETCH.boundMs;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const patchRecord = (patch: Record<string, unknown>) => {
  const file = path.join(h.dir, 'instances.json');
  const reg = JSON.parse(fs.readFileSync(file, 'utf-8'));
  Object.assign(reg.instances.b1, patch);
  fs.writeFileSync(file, JSON.stringify(reg));
};
const types = () => h.events.map(e => e.type).filter(t => /^bot:(update-requested|pulling|rebuilt|pull-failed)$/.test(t));

let server: http.Server;
let port = 0;

function call(method: string, name: string, body?: unknown, token: string | null = TOKEN): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { ...(token === null ? {} : { 'x-bot-token': token }), ...(text ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } : {}) };
    const req = http.request({ host: '127.0.0.1', port, method, path: `/api/bots/b1/${name}`, agent: false, headers }, (res) => {
      let all = '';
      res.on('data', (c) => { all += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode || 0, body: JSON.parse(all) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end(text);
  });
}
const press = () => call('POST', 'request-update');
const status = async () => (await call('GET', 'update-status')).body;
const says = (state: string, detail?: string) => call('POST', 'status', { state, ...(detail ? { detail } : {}) });
const over = () => vi.waitFor(() => expect(containerManager.isBotBusy('b1')).toBeNull(), { timeout: 15_000, interval: 5 });
const phase = (want: string) => vi.waitFor(async () => expect((await status()).running?.phase).toBe(want), { timeout: 15_000, interval: 5 });

beforeAll(async () => {
  server = http.createServer(hooks.createHookApp({ clients: new Set() } as any));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as net.AddressInfo).port;
});
beforeEach(() => {
  reset();
  Object.assign(h, { listed: true, fetchGate: null, headUnread: false, events: [], sent: [], answer: { dm: 'sent' }, sendGate: null, onVerify: null });
  forgetReport('b1');
  Object.assign(CHECK, { boundMs: LONG, waitingMs: LONG });
  FETCH.boundMs = LONG;
});
afterAll(async () => {
  await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

async function onlineBot(): Promise<void> {
  await runningBot(false);
  recordReport('b1', 'online');
}

describe('NM147 a hook whose token cannot be checked, because instances.json does not read', () => {
  const HOOKS: Array<[string, string]> = [['GET', 'updates'], ['POST', 'webui-ready'], ['POST', 'status'], ['POST', 'request-update'], ['GET', 'update-status'], ['POST', 'schema-backup']];
  it.each(HOOKS)('%s %s answers 503 and not that the token is invalid, and nothing runs', async (method, name) => {
    writeBot(false);
    fs.writeFileSync(path.join(h.dir, 'instances.json'), '{ not json');
    const from = fake.calls.length;
    const body = name === 'status' ? { state: 'online' } : undefined;
    expect(await call(method, name, body)).toEqual({ status: 503, body: { success: false, error: "The manager cannot read its list of bots, so it can't confirm this token. Nothing was changed." } });
    expect(await call(method, name, body, null)).toEqual({ status: 401, body: { success: false, error: 'X-Bot-Token header required' } });
    expect(fake.calls.slice(from)).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it('a bot that a readable file does not list, and a wrong token, answer 403', async () => {
    writeBot(false);
    expect(await call('GET', 'update-status', undefined, 'wrong')).toEqual({ status: 403, body: { success: false, error: 'Invalid token' } });
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: {} }));
    expect(await call('GET', 'update-status')).toEqual({ status: 403, body: { success: false, error: 'Invalid token' } });
  });
});

describe('NM86 9. request-update answers once the update is admitted or refused', () => {
  const refused: Array<[string, () => void, RegExp]> = [
    ['an env store that cannot be read', () => fs.writeFileSync(path.join(h.dir, 'bots', 'b1', 'env', 'storage.json'), '{broken'), /env store for this instance cannot be read/],
    ['a bot with no source', () => patchRecord({ sourceId: null }), /has no source/],
    ['a source that is not in the source list', () => { h.listed = false; }, /not in the source list/],
    ['a ready image', () => patchRecord({ sourceType: 'docker-image', sourceId: null, imageRef: 'x/y:1' }), /ready image/],
  ];
  it.each(refused)('409 for %s, and nothing is broadcast', async (_name, spoil, text) => {
    await onlineBot();
    spoil();
    const from = fake.calls.length;
    expect(await press()).toEqual({ status: 409, body: { success: false, error: expect.stringMatching(text) } });
    await over();
    expect(types()).toEqual([]);
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toEqual([]);
    expect(stored().lastUpdate).toBeUndefined();
  }, 40_000);

  it('409 for a busy bot, which is not another update\'s answer', async () => {
    await onlineBot();
    const first = await press();
    expect(first).toMatchObject({ status: 200, body: { success: true, message: 'Update started', updateId: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
    expect(await press()).toEqual({ status: 409, body: { success: false, error: "Operation 'update' is already in progress for this bot" } });
    expect(types()).toEqual(['bot:update-requested']);
    await phase('checking');
    await says('online');
    await over();
    expect((await status()).last.id).toBe(first.body.updateId);
    expect(types()).toEqual(['bot:update-requested', 'bot:rebuilt']);
  }, 40_000);

  it('409 when the lane cannot be written', async () => {
    await onlineBot();
    const write = atomicFile.writeFileAtomic;
    const spy = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"op":\s*"update"/.test(String(data)) && String(file).endsWith('instances.json')) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    try {
      expect(await press()).toMatchObject({ status: 409, body: { success: false, error: expect.stringContaining('ENOSPC') } });
    } finally {
      spy.mockRestore();
    }
    expect(types()).toEqual([]);
  }, 40_000);

  it('200 while another build holds the source, and update-status follows it to its end', async () => {
    await onlineBot();
    expect(await status()).toEqual({ success: true, running: null, last: null });
    let free!: () => void;
    const holder = sourceManager.withSourceLock('src1', () => new Promise<void>(resolve => { free = resolve; }));
    let id = '';
    try {
      const r = await press();
      expect(r.status).toBe(200);
      id = r.body.updateId;
      expect(await status()).toEqual({ success: true, running: { id, phase: 'building', startedAt: stored().lane.startedAt }, last: null });
    } finally {
      free();
      await holder;
    }
    const phases: string[] = [];
    fake.onUp = () => { phases.push(stored().lane.step); };
    await phase('checking');
    expect(phases).toEqual(['start']);
    expect((await status()).running.id).toBe(id);
    await says('online', 'Left out: poll');
    await over();
    const { running, last } = await status();
    expect(running).toBeNull();
    expect(last).toEqual({ id, result: 'updated', from: A, to: B, startedAt: expect.any(String), finishedAt: expect.any(String), text: expect.stringMatching(/^Updated to bbbbbbb on .+ UTC\. Left out: poll\.$/) });
  }, 40_000);

  it('the phase is starting while the new version starts', async () => {
    await onlineBot();
    CHECK.boundMs = 50;
    let during: any;
    fake.onUp = () => { during = updateOutcome.updateStatus('b1').running; };
    await press();
    await over();
    expect(during).toMatchObject({ phase: 'starting' });
  }, 40_000);

  it('a fetch that fails: 200, then failed, with the text and no commit', async () => {
    await onlineBot();
    h.fetchError = 'Could not resolve host';
    const r = await press();
    expect(r.status).toBe(200);
    await over();
    const { running, last } = await status();
    expect(running).toBeNull();
    expect(last).toMatchObject({ id: r.body.updateId, result: 'failed', text: 'The update did not start: the source could not be fetched (Could not resolve host). Nothing was changed.' });
    expect(last).not.toHaveProperty('to');
    expect(types()).toEqual(['bot:update-requested', 'bot:pull-failed']);
  }, 40_000);

  it('the head moves between the press and the build: the built commit is named', async () => {
    await onlineBot();
    let free!: () => void;
    const holder = sourceManager.withSourceLock('src1', () => new Promise<void>(resolve => { free = resolve; }));
    await press();
    h.head = C;
    free();
    await holder;
    await phase('checking');
    await says('online');
    await over();
    expect((await status()).last).toMatchObject({ to: C, text: expect.stringMatching(/^Updated to ccccccc on /) });
  }, 40_000);

  it('NM92: an update whose commit could not be read ends updated, and its text names no commit', async () => {
    await runningBot(false);
    h.headUnread = true;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    const { lastUpdate } = stored();
    expect(lastUpdate.result).toBe('updated');
    expect(lastUpdate).not.toHaveProperty('to');
    expect(lastUpdate.text).toMatch(/^Updated on \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/);
    expect(fake.images[services().app.image].labels).toEqual({ 'dbm.bot': 'b1', 'dbm.commit': '' });
  }, 40_000);

  it('the commit could not be read and the container does not stay up: the text says so of the new version', async () => {
    await runningBot(false);
    h.headUnread = true;
    h.onVerify = () => { delete fake.containers['b1-app-1']; };
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false, error: 'The new version was started, but its container did not stay up. The bot does not run. Push a fix, then press Update.' });
    expect(stored().lastUpdate).not.toHaveProperty('to');
  }, 40_000);

  it('the commit could not be read and the bot is stopped: the text says that the new version was built', async () => {
    await runningBot(false);
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    h.headUnread = true;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(stored().lastUpdate.text).toBe('Built the new version. The bot is stopped, as it was before. The new version starts with the next Start.');
  }, 40_000);

  it('the commit could not be read and the step before the start cannot be saved: the text says that the new version was built and not started', async () => {
    await runningBot(false);
    h.headUnread = true;
    const write = atomicFile.writeFileAtomic;
    const refusedWrite = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"step":\s*"start"/.test(String(data))) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    try {
      expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false, error: 'Built the new version, but it was not started: ENOSPC. The bot still runs the version from before. Restart applies the new version.' });
    } finally {
      refusedWrite.mockRestore();
    }
  }, 40_000);

  it('the commit could not be read and the build fails: the text has the error of the build', async () => {
    await runningBot(false);
    h.headUnread = true;
    fake.buildFail = () => 'TS2322';
    const text = 'The update failed while it was built; the deployed compose file was not changed. The bot still runs the version from before. Docker build failed with exit code 1: TS2322';
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false, error: text });
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', text });
  }, 40_000);

  it('update-status takes the token rule and says nothing runs during another operation or beside an old lane', async () => {
    await onlineBot();
    expect((await call('GET', 'update-status', undefined, null)).status).toBe(401);
    expect((await call('GET', 'update-status', undefined, 'x')).status).toBe(403);
    patchRecord({ lane: { op: 'update', id: 'old', wasRunning: true, ended: true, step: 'start', startedAt: '2026-12-22T00:00:00.000Z' } });
    expect((await status()).running).toBeNull();
    let during: any;
    fake.onUp = () => { during ??= containerManager.isBotBusy('b1'); };
    const restart = containerManager.restartBot('b1');
    expect((await status()).running).toBeNull();
    await restart;
    expect(during).toBe('restart');
  }, 40_000);

  /** Presses Update on b1, whose Update is admitted as u1 and then ends as `end` says; the route's answer is the admission's. */
  async function pressed(end: () => containerManager.LaneResult): Promise<void> {
    writeBot(false, { status: 'running' });
    const update = vi.spyOn(containerManager, 'pullAndRebuild').mockImplementation(async (_id, opts) => { opts?.onAdmitted?.('u1'); return end(); });
    try {
      expect(await press()).toEqual({ status: 200, body: { success: true, message: 'Update started', updateId: 'u1' } });
    } finally {
      update.mockRestore();
    }
  }
  /** The frames sent, once there are two: the request's and the end's. */
  const frames = async () => {
    await vi.waitFor(() => expect(h.events).toHaveLength(2), { timeout: 5000, interval: 5 });
    return h.events;
  };

  it("the manager's log says that the bot itself asked for the update", async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await pressed(() => ({ success: true }));
      expect(log.mock.calls.map(c => String(c[0])).filter(l => l === '' || l.startsWith('[API]'))).toEqual(['[API] Bot b1 requested self-update']);
    } finally {
      log.mockRestore();
    }
  }, 40_000);

  it('the message sent when an update is admitted names the bot', async () => {
    await pressed(() => ({ success: true }));
    expect((await frames())[0]).toEqual({ type: 'bot:update-requested', data: { id: 'b1' } });
  }, 40_000);

  it('an update that throws after its admission is sent as failed, with the error', async () => {
    await pressed(() => { throw new Error('the disk is full'); });
    expect((await frames())[1]).toEqual({ type: 'bot:pull-failed', data: { id: 'b1', error: 'the disk is full' } });
  }, 40_000);

  it("the message of a finished update holds the bot's record without its token", async () => {
    await pressed(() => ({ success: true }));
    const { type, data } = (await frames())[1];
    expect(type).toBe('bot:rebuilt');
    expect(data).toMatchObject({ id: 'b1', status: 'running', activeOp: null });
    expect(data).toEqual({ ...containerManager.withoutRecordSecrets(containerManager.getBot('b1')), activeOp: null });
    expect(data).not.toHaveProperty('updateToken');
  }, 40_000);

  it('the message of an update that finished with a warning holds the warning', async () => {
    const warning = 'The manager could not record how the update ended: ENOSPC';
    await pressed(() => ({ success: true, warning }));
    expect((await frames())[1]).toMatchObject({ type: 'bot:rebuilt', data: { id: 'b1', warning } });
  }, 40_000);

  it('the message of a failed update names the bot and the reason', async () => {
    const error = 'The update did not start: no route.';
    await pressed(() => ({ success: false, error }));
    expect((await frames())[1]).toEqual({ type: 'bot:pull-failed', data: { id: 'b1', error } });
  }, 40_000);

  it('an error after the admission is logged as one of an admitted update', async () => {
    const fault = new Error('boom');
    const record = vi.spyOn(containerManager, 'withoutRecordSecrets').mockImplementation(() => { throw fault; });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await pressed(() => ({ success: true }));
      await vi.waitFor(() => expect(error).toHaveBeenCalled(), { timeout: 5000, interval: 5 });
      expect(error.mock.calls).toEqual([['[Hooks] Error after an update was admitted:', fault]]);
      expect(types()).toEqual(['bot:update-requested']);
    } finally {
      error.mockRestore();
      record.mockRestore();
    }
  }, 40_000);

  it('update-status that fails answers 500 with the reason', async () => {
    writeBot(false);
    const read = vi.spyOn(updateOutcome, 'updateStatus').mockImplementation(() => { throw new Error('boom'); });
    try {
      expect(await call('GET', 'update-status')).toEqual({ status: 500, body: { success: false, error: 'Error: boom' } });
    } finally {
      read.mockRestore();
    }
  }, 40_000);

  it("a build error keeps a word that is also the platform's default password when no build arg carries it", async () => {
    writeBot(false);
    vi.stubEnv('APP_DEFAULT_PASSWORD', 'casaos');
    fake.buildFail = () => 'cp: cannot stat casaos/app.json';
    try {
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: false, error: 'Error: Docker build failed with exit code 1: cp: cannot stat casaos/app.json' });
    } finally {
      vi.unstubAllEnvs();
    }
  }, 40_000);
});

describe('NM86 10. updates carries checked', () => {
  const check = async () => (await call('GET', 'updates')).body;

  it('is true only after a fetch that worked', async () => {
    await runningBot(false);
    expect(await check()).toEqual({ success: true, checked: true, hasUpdates: true, behindBy: 2 });
    h.head = A;
    expect(await check()).toEqual({ success: true, checked: true, hasUpdates: false, behindBy: 0 });
  }, 40_000);

  const unsure: Array<[string, () => void, RegExp]> = [
    ['the source is not fetched', () => { h.head = A; h.fetchError = 'no route'; }, /could not be fetched from its repository/],
    ['the source is not in the list', () => { h.listed = false; }, /not in the source list/],
    ['the head is not read', () => { h.headUnread = true; }, /current commit could not be read/],
    ['no built commit is recorded', () => patchRecord({ lastBuiltCommit: null }), /no record of the commit/],
  ];
  it.each(unsure)("can't confirm: %s", async (_name, spoil, text) => {
    await runningBot(false);
    spoil();
    const body = await check();
    expect(body).toMatchObject({ success: true, checked: false, hasUpdates: false, cantConfirm: expect.stringMatching(text) });
    expect(body.message).toBe(body.cantConfirm);
  }, 40_000);

  it('a source that is not fetched while the built commit is behind its clone: not checked, and the update is still named', async () => {
    await runningBot(false);
    h.fetchError = 'no route';
    const body = await check();
    expect(body).toMatchObject({ success: true, checked: false, hasUpdates: true, behindBy: 2, message: expect.stringMatching(/could not be fetched/) });
    expect(body).not.toHaveProperty('cantConfirm');
  }, 40_000);

  it('a bot with no source and one from a ready image are not checked, with the sentence', async () => {
    await runningBot(false);
    patchRecord({ sourceId: null });
    expect(await check()).toMatchObject({ checked: false, hasUpdates: false, message: expect.stringMatching(/no source/) });
    patchRecord({ sourceType: 'docker-image' });
    expect(await check()).toMatchObject({ checked: false, hasUpdates: false, message: expect.stringMatching(/ready image/) });
  }, 40_000);

  it('the wait for the fetch ends after 90 s, also while the source lock is held', async () => {
    await runningBot(false);
    h.head = A;
    expect(BOUND).toBe(90_000);
    FETCH.boundMs = 40;
    let free!: () => void;
    h.fetchGate = new Promise<void>(resolve => { free = resolve; });
    expect(await check()).toMatchObject({ checked: false, cantConfirm: expect.stringMatching(/could not be fetched/) });
    free();
    h.fetchGate = null;
    await sourceManager.withSourceLock('src1', async () => {
      expect(await check()).toMatchObject({ checked: false, cantConfirm: expect.stringMatching(/could not be fetched/) });
    });
    FETCH.boundMs = LONG;
    expect(await check()).toMatchObject({ checked: true });
  }, 40_000);

  it('a fetch that takes too long is logged with the bound in seconds', async () => {
    writeBot(false, { lastBuiltCommit: A });
    FETCH.boundMs = 40;
    let free!: () => void;
    h.fetchGate = new Promise<void>(resolve => { free = resolve; });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await check();
      expect(warn.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[API]'))).toEqual(['[API] Failed to fetch source for update check: Error: no answer within 0.04 s']);
    } finally {
      free();
      warn.mockRestore();
    }
  }, 40_000);

  it('a check whose fetch was in time leaves no timer behind', async () => {
    writeBot(false, { lastBuiltCommit: A });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const answer = hooks.updateCheck(containerManager.getBot('b1')!);
      expect(vi.getTimerCount()).toBe(1);
      expect(await answer).toMatchObject({ checked: true, hasUpdates: false });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }, 40_000);
});

describe("NM86 11. the owner's message", () => {
  const KEY = `b1:update:not-online:${B}`;
  const told = () => vi.waitFor(() => expect(stored().ownerMessage.sent).toBe(true), { timeout: 5000, interval: 5 });

  /** An Update to the source's head whose new version says it is held. */
  async function heldUpdate(): Promise<void> {
    const r = await press();
    expect(r.status).toBe(200);
    await phase('checking');
    await says('held', 'it crashed 3 times');
    await over();
  }

  it('an update that ends with the bot not online is told once per commit, with its time', async () => {
    await onlineBot();
    await heldUpdate();
    await told();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].key).toBe(KEY);
    expect(h.sent[0].text).toContain(stored().lastUpdate.text);
    expect(h.sent[0].text).toContain(`${stored().lastUpdate.finishedAt.slice(0, 16).replace('T', ' ')} UTC`);

    await says('online');
    fake.images[fake.containers['b1-app-1'].image].labels!['dbm.commit'] = A;
    await heldUpdate();
    await pause(30);
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', to: B });
    expect(h.sent).toHaveLength(1);

    await says('online');
    fake.images[fake.containers['b1-app-1'].image].labels!['dbm.commit'] = A;
    h.head = C;
    await heldUpdate();
    await told();
    expect(h.sent.map(s => s.key)).toEqual([KEY, `b1:update:not-online:${C}`]);
  }, 60_000);

  it('a send that fails is made again at the next online report, not at another report, and then no more', async () => {
    await onlineBot();
    h.answer = { dm: 'failed', dmError: 'no answer' };
    await heldUpdate();
    await vi.waitFor(() => expect(h.sent).toHaveLength(1), { timeout: 5000, interval: 5 });
    await pause(20);
    expect(stored().ownerMessage.sent).toBe(false);
    await says('starting');
    await says('waiting', 'x');
    await pause(20);
    expect(h.sent).toHaveLength(1);
    h.answer = { dm: 'sent' };
    await says('online');
    await told();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toEqual(h.sent[0]);
    await says('online');
    await pause(20);
    expect(h.sent).toHaveLength(2);
  }, 40_000);

  it.each(['ends well', 'fails in its build'])('a message still owed when the next update %s is sent at the next online report, once', async (how) => {
    await onlineBot();
    h.answer = { dm: 'failed', dmError: 'no answer' };
    await heldUpdate();
    await vi.waitFor(() => expect(h.sent).toHaveLength(1), { timeout: 5000, interval: 5 });
    await pause(20);
    h.head = C;
    if (how !== 'ends well') fake.buildFail = () => 'TS2322';
    await press();
    await over();
    expect(stored().lastUpdate).toMatchObject({ result: how === 'ends well' ? 'updated' : 'failed', to: C });
    h.answer = { dm: 'sent' };
    const before = h.sent.length;
    await says('online');
    await told();
    await says('online');
    await pause(20);
    expect(h.sent.slice(before)).toEqual([h.sent[0]]);
  }, 40_000);

  it.each([['the container is down', 'not-online'], ['docker does not answer', 'updated']])('a start that succeeded, after which %s, is told', async (how, result) => {
    await onlineBot();
    await says('waiting', 'x');
    h.onVerify = () => { if (how === 'the container is down') delete fake.containers['b1-app-1']; else fake.silent = ['ps']; };
    await press();
    await over();
    await told();
    expect(stored().lastUpdate.result).toBe(result);
    expect(h.sent.map(s => s.key)).toEqual([`b1:update:${result}:${B}`]);
  }, 40_000);

  it('nothing is sent when the new version said online and only docker did not answer afterwards; the text says so and the lane stays', async () => {
    await onlineBot();
    await press();
    await phase('checking');
    fake.silent = ['ps'];
    await says('online');
    await over();
    await pause(30);
    expect(stored().lastUpdate.result).toBe('updated');
    expect(stored().lastUpdate.text).toMatch(/^Updated to bbbbbbb on \d{4}-\d\d-\d\d \d\d:\d\d UTC\. Can't confirm whether the bot runs: docker did not answer\.$/);
    expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
    expect(stored().ownerMessage).toBeUndefined();
    expect(h.sent).toEqual([]);
  }, 40_000);

  it('a report that arrives while the message is being sent does not send it twice', async () => {
    await onlineBot();
    let free!: () => void;
    h.sendGate = new Promise<void>(resolve => { free = resolve; });
    await heldUpdate();
    await vi.waitFor(() => expect(h.sent).toHaveLength(1), { timeout: 5000, interval: 5 });
    await says('online');
    await says('online');
    free();
    await told();
    expect(h.sent).toHaveLength(1);
  }, 40_000);

  it('nothing is sent for an update that ended updated', async () => {
    await onlineBot();
    await press();
    await phase('checking');
    await says('online');
    await over();
    await says('online');
    await pause(30);
    expect(stored().lastUpdate.result).toBe('updated');
    expect(stored().ownerMessage).toBeUndefined();
    expect(h.sent).toEqual([]);
  }, 40_000);

  it('nothing is sent for a build that failed beside the running bot, nor for a stopped bot', async () => {
    await onlineBot();
    fake.buildFail = () => 'TS2322';
    await press();
    await over();
    expect(stored().lastUpdate.result).toBe('failed');
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    await press();
    await over();
    await pause(30);
    expect(stored().lastUpdate.result).toBe('failed');
    expect(h.sent).toEqual([]);
  }, 40_000);

  it('a build that failed and left the bot down is told', async () => {
    await onlineBot();
    fake.onBuild = () => { delete fake.containers['b1-app-1']; };
    fake.buildFail = () => 'TS2322';
    fake.upFail = /./;
    await press();
    await over();
    await told();
    expect(h.sent.map(s => s.key)).toEqual([`b1:update:failed:${B}`]);
  }, 40_000);

  it('the message does not hold the update: the bot is free while it is sent', async () => {
    await onlineBot();
    let free!: () => void;
    h.sendGate = new Promise<void>(resolve => { free = resolve; });
    await heldUpdate();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(stored().ownerMessage.sent).toBe(false);
    free();
    await told();
  }, 40_000);

  const owed = (key: string) => ({ ownerMessage: { key, text: 'An update ended.', sent: false } });
  const line = (why: string) => `[Update] Can't confirm that the owner was told how the update of B1 ended (${why}); the message is sent again when the bot reports that it is online`;

  /** What the manager's log says while the owner's message is sent once for each answer. */
  async function warned(answers: Array<Record<string, unknown>>): Promise<string[]> {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const answer of answers) {
        h.answer = answer;
        await updateOutcome.tellOwner('b1');
      }
      return warn.mock.calls.map(c => String(c[0]));
    } finally {
      warn.mockRestore();
    }
  }

  it("a send that fails is logged with the bot's reason, and the message stays owed", async () => {
    writeBot(false, owed('k-reason'));
    expect(await warned([{ dm: 'failed', dmError: 'no answer' }])).toEqual([line('no answer')]);
    expect(stored().ownerMessage.sent).toBe(false);
  }, 40_000);

  it('a send that fails again for the same reason is logged once, and another reason is logged', async () => {
    writeBot(false, owed('k-once'));
    const noAnswer = { dm: 'failed', dmError: 'no answer' };
    expect(await warned([noAnswer, noAnswer, { dm: 'failed', dmError: 'no channel' }])).toEqual([line('no answer'), line('no channel')]);
    expect(h.sent).toHaveLength(3);
  }, 40_000);

  it('a send that fails without a reason is logged as one the bot did not take', async () => {
    writeBot(false, owed('k-silent'));
    expect(await warned([{ dm: 'unknown' }])).toEqual([line('the bot did not take it')]);
  }, 40_000);

  it('a send that fails after the same message was sent once is logged again', async () => {
    writeBot(false, owed('k-again'));
    const noAnswer = { dm: 'failed', dmError: 'no answer' };
    expect(await warned([noAnswer, { dm: 'sent' }])).toEqual([line('no answer')]);
    expect(stored().ownerMessage.sent).toBe(true);
    patchRecord(owed('k-again'));
    expect(await warned([noAnswer])).toEqual([line('no answer')]);
  }, 40_000);

  it('a bot without the hook for messages: nothing is logged, and the message stays owed', async () => {
    writeBot(false, owed('k-no-hook'));
    expect(await warned([{ dm: 'unsupported' }])).toEqual([]);
    expect(h.sent).toHaveLength(1);
    expect(stored().ownerMessage.sent).toBe(false);
  }, 40_000);

  it('a bot deleted while its message is being sent: nothing is logged', async () => {
    writeBot(false, owed('k-gone'));
    let free!: () => void;
    h.sendGate = new Promise<void>(resolve => { free = resolve; });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const sending = updateOutcome.tellOwner('b1');
      await vi.waitFor(() => expect(h.sent).toHaveLength(1), { timeout: 5000, interval: 5 });
      fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: {} }));
      free();
      await sending;
      expect(warn.mock.calls.map(c => String(c[0]))).toEqual([]);
      expect(containerManager.getBot('b1')).toBeNull();
    } finally {
      free();
      warn.mockRestore();
    }
  }, 40_000);

  it("a text about a bot hides that bot's token and nothing else, and for a bot that is gone it stays as it is", () => {
    writeBot(false);
    const text = `Stryker was here with ${TOKEN}`;
    expect(containerManager.scrubbedRecordText('b1', text)).toBe('Stryker was here with ***');
    expect(containerManager.scrubbedRecordText('gone', text)).toBe(text);
  });
});
