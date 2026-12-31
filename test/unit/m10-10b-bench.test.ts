import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-10b-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/docker/containerManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/containerManager')>()),
  getBot: (id: string) => (id === 'test' ? { id, status: 'stopped' } : null),
  cutOpOf: () => null,
}));

import fs from 'fs';
import { logCollectors } from '../../src/build/logCollector';
import {
  Bot, containerFrameLine, deleteBot, listBots, readBotConfig, readBotEnv, readBotList, readContainers, readFleetBackups, readManagerVersion, readTerminalOptions, readVault, saveTerminalOptions, setWebAuth,
} from '../../src/cli/tui/api';
import { field } from '../../src/cli/tui/fields';
import { form } from '../../src/cli/tui/form';
import { Session } from '../../src/cli/tui/session';
import type { Ui } from '../../src/cli/tui/ui';
import type { FrameWriter } from '../../src/cli/tui/writer';
import { parseDockerLogLine } from '../../src/docker/dockerClient';
import { createBotRoutes } from '../../src/webui/routes/bots';
import type { Frame } from './m1-fake';
import { community, home, saves, SECRET, world } from './one-forms';
import { type MadeUpBot, OneManager, OPTIONS_PATH } from './one-manager';
import { endPrograms, type Size } from './one-terminal';
import { type How, runWalk, SIZES, startWalker, type Walk, walkCases, Walker } from './one-walk';
import { CHILD_TEST_MS, pollUntil } from './wait';

vi.setConfig({ testTimeout: CHILD_TEST_MS });

afterEach(async () => {
  await endPrograms();
  vi.restoreAllMocks();
  logCollectors.remove('test');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

const named = async (manager: OneManager, id: string): Promise<Bot> => (await listBots(manager.client)).find((b) => b.id === id)!;
type Data = { type: string } & Record<string, any>;
/** The frames of a bot's operation, gathered from now on. */
function follow(manager: OneManager, id: string) {
  const frames: Data[] = [];
  const ended = manager.client.sse(`/api/bots/${id}/build-logs`, (f) => frames.push(f.data as Data));
  return { frames, ended };
}
const states = (f: Data) => f.steps.map((s: { id: string; state: string }) => `${s.id}:${s.state}`).join(' ');

// The lists that m10-8-steps.test.ts pins for the real manager, in "7. the steps of each operation" and "8. an update that does not end well".
const START = ['start:waiting', 'start:working', 'start:done'];
const START_BUILDS = ['start:waiting', 'fetch:working start:waiting', 'fetch:done build:working start:waiting', 'fetch:done build:done start:waiting', 'fetch:done build:done start:working', 'fetch:done build:done start:done'];
const RESTART = ['stop:waiting start:waiting', 'stop:working start:waiting', 'stop:done start:waiting', 'stop:done start:working', 'stop:done start:done'];
const RESTART_BUILDS = [
  'stop:waiting start:waiting', 'stop:working start:waiting', 'stop:not-needed start:waiting', 'stop:not-needed fetch:working start:waiting', 'stop:not-needed fetch:done build:working start:waiting',
  'stop:not-needed fetch:done build:done start:waiting', 'stop:not-needed fetch:done build:done start:working', 'stop:not-needed fetch:done build:done start:done',
];
const BUILD = ['fetch:waiting build:waiting', 'fetch:working build:waiting', 'fetch:done build:working', 'fetch:done build:done'];
const AN_UPDATE = [
  'fetch:waiting build:waiting start:waiting', 'fetch:working build:waiting start:waiting', 'fetch:done build:working start:waiting', 'fetch:done build:done start:waiting',
  'fetch:done build:done start:working', 'fetch:done build:done start:done',
];
const AN_UPDATE_ONLINE = [
  ...AN_UPDATE.slice(0, 4), 'fetch:done build:done start:waiting online:waiting', 'fetch:done build:done start:working online:waiting',
  'fetch:done build:done start:done online:working', 'fetch:done build:done start:done online:done',
];
const GOING_BACK = [...AN_UPDATE_ONLINE.slice(0, -1), 'fetch:done build:done start:done online:failed', 'fetch:done build:done start:done online:failed back:working'];

describe('m10-10b the fake manager', () => {
  it('remembers the options of the terminal, and saves none of a change that names a wrong value', async () => {
    const m = new OneManager({ options: { borders: 'ascii' } });
    expect(await saveTerminalOptions(m.client, { colours: 'off' }, 1000)).toMatchObject({ ok: true, value: { colours: 'off', borders: 'ascii' } });
    expect(await saveTerminalOptions(m.client, { spacing: 'compact', colours: 'pink' }, 1000)).toEqual({ ok: false, text: 'Nothing was saved: colours cannot be pink.' });
    const read = await readTerminalOptions(m.client, 1000);
    expect(read).toMatchObject({ ok: true, value: { values: { colours: 'off', borders: 'ascii', spacing: 'roomy' }, problems: [] } });
    expect(m.count('PUT', OPTIONS_PATH)).toBe(2);
  });

  it('lists the made-up bots, or the ones it is given', async () => {
    expect((await listBots(new OneManager().client)).map((b) => [b.id, b.displayName, b.status, b.updateAvailable])).toEqual([
      ['community', 'Community Bot', 'running', false], ['test', 'Test Bot', 'stopped', false], ['music', 'Music Bot', 'running', true],
    ]);
    expect(await listBots(new OneManager({ bots: [] }).client)).toEqual([]);
  });

  it('marks a saved change of a running bot as waiting until the bot starts anew, and of a stopped one as nothing', async () => {
    const m = new OneManager();
    const save = (id: string) => m.client.request('PUT', `/api/bots/${id}/env`, { body: { vars: { SIGN: '/' }, removed: ['LANGUAGE'] } });
    expect((await save('community')).body).toMatchObject({ success: true, notApplied: true });
    expect((await save('test')).body).not.toHaveProperty('notApplied');
    expect([(await named(m, 'community')).pendingApply, (await named(m, 'test')).pendingApply]).toEqual([true, false]);
    expect(m.bot('community').env).toEqual({ SIGN: '/' });
    const session = new Session(m.client);
    expect(await session.act(await named(m, 'community'), 'restart')).toEqual({ ok: true, text: 'Restarted Community Bot.' });
    session.stop();
    expect((await named(m, 'community')).pendingApply).toBe(false);
  });

  it('runs an operation through its steps, refuses a second one meanwhile, and says how it ended', async () => {
    const m = new OneManager();
    m.stepMs = null;
    const { body } = await m.client.request('POST', '/api/bots/music/update');
    const { opId } = body as { opId: string };
    const { frames, ended } = follow(m, 'music');
    expect((await named(m, 'music')).activeOp).toBe('update');
    expect(await m.client.request('POST', '/api/bots/music/start')).toMatchObject({ status: 409, body: { success: false, error: "Operation 'update' already in progress" } });
    while (m.log('music').opState === 'running') m.advance('music');
    await ended;
    expect(frames.filter((f) => f.type === 'steps').map(states)).toEqual(AN_UPDATE_ONLINE);
    expect(frames.at(-1)).toMatchObject({ type: 'done', op: 'update', opId, currentStatus: 'running' });
    expect(await named(m, 'music')).toMatchObject({ updateAvailable: false, activeOp: null });
    const later = follow(m, 'music');
    await later.ended;
    expect(later.frames.map((f) => f.type).slice(-2)).toEqual(['steps', 'done']);
  });

  /** Every list of steps of one operation, and the error it ended with. */
  async function lists(bot: Partial<MadeUpBot>, op: string, atStep?: string) {
    const m = new OneManager();
    m.stepMs = null;
    Object.assign(m.bot('test'), bot);
    const log = m.log('test');
    const seen: string[] = [];
    log.on('steps', () => seen.push(states({ type: 'steps', steps: log.getSteps() })));
    if (atStep) m.failNext(`POST /api/bots/test/${op}`, { error: 'boom', atStep });
    await m.client.request('POST', `/api/bots/test/${op}`);
    while (log.opState === 'running') m.advance('test');
    return { seen, error: log.opError, m };
  }
  const RUNS = { status: 'running', reportsOnline: false } as const;
  const ONLINE = { status: 'running', reportsOnline: true, updateAvailable: true } as const;

  const good: Array<[name: string, bot: Partial<MadeUpBot>, op: string, expected: string[]]> = [
    ['a start', {}, 'start', START],
    ['a start that builds first', { needsBuild: true }, 'start', START_BUILDS],
    ['a start that applies a build to a running bot', { ...RUNS, pendingApply: true }, 'start', START],
    ['a restart', RUNS, 'restart', RESTART],
    // Its end is the one of "9. ... a cut build or restart: the list is the one of a first run".
    ['a restart of a stopped bot', {}, 'restart', ['stop:waiting start:waiting', 'stop:working start:waiting', 'stop:not-needed start:waiting', 'stop:not-needed start:working', 'stop:not-needed start:done']],
    ['a restart whose start builds first', { needsBuild: true }, 'restart', RESTART_BUILDS],
    ['a build', {}, 'build', BUILD],
    ['an update of a bot that runs', RUNS, 'update', AN_UPDATE],
    ['an update of a bot that is stopped', {}, 'update', BUILD],
    ['an update of a bot that was online', ONLINE, 'update', AN_UPDATE_ONLINE],
  ];
  for (const [name, bot, op, expected] of good) {
    it(`makes the steps of the real manager: ${name}`, async () => {
      const { seen, error, m } = await lists(bot, op);
      expect(seen).toEqual(expected);
      expect(error).toBeNull();
      expect(m.bot('test').needsBuild).toBe(false);
    });
  }

  const bad: Array<[name: string, bot: Partial<MadeUpBot>, op: string, atStep: string, expected: string[]]> = [
    ['a start whose start fails', {}, 'start', 'start', [...START.slice(0, 2), 'start:failed']],
    ['a start whose fetch fails', { needsBuild: true }, 'start', 'fetch', [...START_BUILDS.slice(0, 2), 'fetch:failed start:not-reached']],
    ['a start whose build fails', { needsBuild: true }, 'start', 'build', [...START_BUILDS.slice(0, 3), 'fetch:done build:failed start:not-reached']],
    ['a restart whose stop fails', RUNS, 'restart', 'stop', [...RESTART.slice(0, 2), 'stop:failed start:not-reached']],
    ['a restart whose start fails', RUNS, 'restart', 'start', [...RESTART.slice(0, 4), 'stop:done start:failed']],
    ['a restart whose build fails', { needsBuild: true }, 'restart', 'build', [...RESTART_BUILDS.slice(0, 5), 'stop:not-needed fetch:done build:failed start:not-reached']],
    ['a build whose fetch fails', {}, 'build', 'fetch', [...BUILD.slice(0, 2), 'fetch:failed build:not-reached']],
    ['a build that fails', {}, 'build', 'build', [...BUILD.slice(0, 3), 'fetch:done build:failed']],
    ['an update whose fetch fails', RUNS, 'update', 'fetch', [...AN_UPDATE.slice(0, 2), 'fetch:failed build:waiting start:waiting', 'fetch:failed build:not-reached start:not-reached']],
    ['an update whose build fails', RUNS, 'update', 'build', [...AN_UPDATE.slice(0, 3), 'fetch:done build:failed start:waiting', 'fetch:done build:failed start:not-reached']],
    ['an update of a stopped bot whose build fails', {}, 'update', 'build', [...BUILD.slice(0, 3), 'fetch:done build:failed']],
    ['an update whose start fails', RUNS, 'update', 'start', [...AN_UPDATE.slice(0, 5), 'fetch:done build:done start:failed']],
    ['an update whose start fails before the wait for online', ONLINE, 'update', 'start', [...AN_UPDATE_ONLINE.slice(0, 6), 'fetch:done build:done start:failed online:not-reached']],
    ['an update that goes back', ONLINE, 'update', 'online', [...GOING_BACK, 'fetch:done build:done start:done online:failed back:done']],
    ['an update whose version from before is not online either', ONLINE, 'update', 'back', [...GOING_BACK, 'fetch:done build:done start:done online:failed back:failed']],
    ['an update that is not online and built no other version', { ...ONLINE, updateAvailable: false }, 'update', 'online', [...AN_UPDATE_ONLINE.slice(0, 7), 'fetch:done build:done start:done online:failed']],
  ];
  for (const [name, bot, op, atStep, expected] of bad) {
    it(`makes the steps of the real manager: ${name}`, async () => {
      const { seen, error } = await lists(bot, op, atStep);
      expect(seen).toEqual(expected);
      expect(error).toBe('boom');
    });
  }

  it('refuses the start of a bot that runs without a step, as the real manager does after its answer', async () => {
    const m = new OneManager();
    m.stepMs = null;
    expect(await m.client.request('POST', '/api/bots/community/start')).toMatchObject({ ok: true });
    const { frames, ended } = follow(m, 'community');
    m.advance('community');
    await ended;
    expect(frames.map((f) => [f.type, f.error])).toEqual([['status', undefined], ['failed', 'Bot is already running']]);
  });

  it('takes no order to fail at a step that the operation does not come to', async () => {
    for (const [bot, op, atStep] of [[{}, 'update', 'start'], [{}, 'start', 'build'], [RUNS, 'update', 'online'], [{ ...ONLINE, updateAvailable: false }, 'update', 'back']] as const) {
      await expect(lists(bot, op, atStep)).rejects.toThrow(`the ${op} of Test Bot has no step "${atStep}"`);
    }
  });

  it('sends the frames that the route of the manager sends for the same operation', async () => {
    const m = new OneManager();
    m.stepMs = null;
    const layer = (createBotRoutes({ clients: new Set() } as any) as any).stack.find((l: any) => l.route?.path === '/:id/build-logs' && l.route.methods.get);
    const open = () => {
      const frames: Data[] = [];
      const res: any = { writable: true, writeHead: () => res, end: () => {}, write: (piece: string) => { if (piece.startsWith('data: ')) frames.push(JSON.parse(piece.slice(6))); return true; } };
      layer.route.stack.at(-1).handle({ params: { id: 'test' }, query: {}, on: () => {} }, res);
      return frames;
    };
    // Times and ids differ, so a value counts by its kind, and the state of each step by itself.
    const form = (frames: Data[]) => frames.map(({ bootId: _boot, ...f }) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, k === 'steps' ? states(f as Data) : ['type', 'op', 'error', 'message'].includes(k) ? v : typeof v])));
    expect(form(follow(m, 'test').frames)).toEqual(form(open()));

    for (const failure of [null, { error: 'boom', atStep: 'build' }]) {
      const real = logCollectors.get('test');
      if (failure) m.failNext('POST /api/bots/test/build', failure);
      await m.client.request('POST', '/api/bots/test/build');
      real.beginOp('build', 'op-1');
      real.steps(['fetch', 'build']);
      const [fake, theirs] = [follow(m, 'test'), open()];
      m.advance('test');
      real.step('fetch');
      real.addLog('build: fetch');
      m.advance('test');
      real.step('build');
      real.addLog('build: build');
      m.advance('test');
      real.endOp(failure ? 'failed' : 'done', failure?.error, 'stopped');
      await fake.ended;
      expect(fake.frames.map((f) => f.type)).toEqual(['steps', 'status', 'steps', 'info', 'steps', 'info', 'steps', failure ? 'failed' : 'done']);
      expect(form(fake.frames)).toEqual(form(theirs));
    }
  });

  it('answers what the home reads of a bot and of itself, by the calls of the present screens', async () => {
    const m = new OneManager();
    m.secrets.push('A KEY', 'ANOTHER');
    expect(await readBotEnv(m.client, 'community')).toMatchObject({ ok: true, value: { success: true, tokenVarName: 'DISCORD_TOKEN', missing: [], vars: expect.arrayContaining([expect.objectContaining({ key: 'LANGUAGE', value: 'English' })]) } });
    expect(await readBotConfig(m.client, 'community')).toMatchObject({ ok: true, value: { success: true, files: [{ path: '/app/config/welcome.json' }] } });
    expect(await readFleetBackups(m.client, 'community', 100)).toMatchObject({ ok: true, value: { backups: m.bot('community').backups } });
    expect(await readContainers(m.client, 'community', 100)).toMatchObject({ ok: true, value: [{ app: false }, { name: 'community-app-1', app: true }] });
    expect(await readManagerVersion(m.client, 100)).toMatchObject({ ok: true, value: { currentCommit: '7c8d9e0', updateAvailable: false } });
    expect(await readVault(m.client)).toMatchObject({ ok: true, value: { groups: [{ type: 'standalone', entries: [{ key: 'A KEY', value: '' }, { key: 'ANOTHER' }] }] } });
    expect(await readBotList(m.client)).toMatchObject({ timeZone: 'UTC', bots: [{ report: { state: 'online' } }, { status: 'stopped' }, {}] });
    m.listFails = 'the registry is damaged';
    await expect(readBotList(m.client)).rejects.toThrow('the registry is damaged');
    await expect(readBotList(m.client)).rejects.toThrow('the registry is damaged');
  });

  it('sets the web login of a bot and removes a bot, as the calls of the present screens ask, and refuses both for a bot it does not have', async () => {
    const m = new OneManager();
    expect(await setWebAuth(m.client, 'community', 'managed')).toMatchObject({ ok: true });
    expect(await named(m, 'community')).toMatchObject({ webAuth: 'managed' });
    expect(await setWebAuth(m.client, 'community', 'other' as 'auto')).toEqual({ ok: false, text: "mode must be 'auto', 'managed' or 'public'" });
    expect(await deleteBot(m.client, 'test', true, true, [])).toEqual({ ok: true, value: { vaulted: true, envDeleted: false, keptDataDir: '/data/bots/test' } });
    expect(await deleteBot(m.client, 'music', false, false, [])).toEqual({ ok: true, value: { vaulted: false, envDeleted: true } });
    expect((await listBots(m.client)).map((b) => b.id)).toEqual(['community']);
    expect(await deleteBot(m.client, 'test', true, true, [])).toEqual({ ok: false, text: 'Bot not found' });
    expect(await setWebAuth(m.client, 'test', 'auto')).toEqual({ ok: false, text: 'Bot not found' });
  });

  it('streams the log of a container: its last lines, each new one, and the end of one that is down; and knows which streams are open', async () => {
    const m = new OneManager();
    m.write('community', 'one', 'two', 'three');
    m.write('test', 'before it stopped');
    const path = (id: string, lines: number) => `/api/bots/${id}/containers/${id}-app-1/logs/stream?lines=${lines}`;
    const read: Frame[] = [];
    const stop = new AbortController();
    const ended = m.client.sse(path('community', 2), (f) => read.push(f), { signal: stop.signal }).catch((err: Error) => err.message);
    m.write('community', 'four');
    expect(m.open()).toEqual([path('community', 2)]);
    stop.abort();
    expect(await ended).toBe('This operation was aborted');
    m.write('community', 'five');
    expect(m.open()).toEqual([]);
    expect(read.map(containerFrameLine)).toEqual([{}, { line: 'two' }, { line: 'three' }, { line: 'four' }]);
    // The form of docker logs --timestamps, which the route hands on: parseDockerLogLine reads it back.
    for (const { data } of read.slice(1) as Array<{ data: { log: string; timestamp: string } }>) expect(parseDockerLogLine(`${data.timestamp} ${data.log}`)).toEqual({ timestamp: data.timestamp, message: data.log });
    const down: Frame[] = [];
    await m.client.sse(path('test', 200), (f) => down.push(f));
    expect(down.map(containerFrameLine)).toEqual([{}, { line: 'before it stopped' }, { end: { ok: true, text: 'docker logs exited; the stream ended.' } }]);
    await expect(m.client.sse('/api/bots/test/containers/other/logs/stream?lines=1', () => {})).rejects.toThrow('returned 404');
  });

  it('fails the next call as it is told, and the one after it not', async () => {
    const m = new OneManager();
    const read = () => readTerminalOptions(m.client, 100);
    const orders: Array<[Parameters<OneManager['failNext']>[1], object]> = [
      [{ error: 'The disk is full' }, { ok: false, text: 'The disk is full' }], ['no answer', { ok: null, text: 'connect ENOENT' }],
      ['hangs', { ok: null, text: 'the manager did not answer within 100 ms' }], ['unreadable', { ok: null, text: 'the reply was not JSON, HTTP 200' }],
    ];
    for (const [failure, said] of orders) {
      m.failNext(`GET ${OPTIONS_PATH}`, failure);
      expect(await listBots(m.client)).toHaveLength(3);
      expect(await read()).toEqual(said);
      expect(await read()).toMatchObject({ ok: true });
    }
  });

  it('fails an operation at the step it is told, leaves the change waiting, and does the next one', async () => {
    const m = new OneManager();
    await m.client.request('PUT', '/api/bots/community/env', { body: { vars: { SIGN: '!' } } });
    m.failNext('POST /api/bots/community/restart', { error: 'It stopped again right after its start.', atStep: 'start' });
    const session = new Session(m.client);
    const bot = await named(m, 'community');
    expect(await session.act(bot, 'restart')).toEqual({ ok: false, text: 'Could not restart Community Bot: It stopped again right after its start.' });
    expect(m.steps('community').map((s) => s.state)).toEqual(['done', 'failed']);
    expect(m.bot('community').pendingApply).toBe(true);
    expect(await session.act(bot, 'restart')).toMatchObject({ ok: true });
    session.stop();
  });
});

describe('m10-10b the walk helper', () => {
  const start = (size: Size = [80, 24], how: How = 'clicks') => startWalker(how, size);
  /** What was written into the terminal while `run` was refused with `why`. */
  async function refused(w: Walker, why: string, run: () => Promise<void>): Promise<void> {
    const write = vi.spyOn(w.program.terminal.input, 'write');
    await expect(run()).rejects.toThrow(why);
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  }

  it('refuses a click on a text that is not on a control, that nothing shows, and that a box covers', async () => {
    const w = await start();
    await refused(w, '"Bot manager" is not on a control', () => w.click('Bot manager'));
    await refused(w, 'Nothing shows "Reboot"', () => w.click('Reboot'));
    await w.click('Help (F1)');
    await w.see(' Help \u2500');
    await refused(w, '"Quit (Q)" is not on a control', () => w.click('Quit (Q)'));
    await w.click('Close (Esc)');
    await w.gone('Close (Esc)');
  });

  it('refuses a click while the mouse is off, and takes any key then', async () => {
    const w = await start();
    await w.click('Select text (F4)');
    await refused(w, 'The mouse is off, so "Bot manager" takes no click', () => w.click('Bot manager'));
    await w.key('x');
    await w.see('Help (F1)');
  });

  it('turns the wheel over a text that a control holds, and refuses it elsewhere and while the mouse is off', async () => {
    const w = await start();
    await refused(w, '"Bot manager" is not on a control', () => w.wheel('Bot manager', 'down'));
    await refused(w, 'Nothing shows "Reboot"', () => w.wheel('Reboot', 'down'));
    const write = vi.spyOn(w.program.terminal.input, 'write');
    await w.wheel('Test Bot', 'down');
    expect(write.mock.calls).toEqual([['\x1b[<65;8;6M']]);
    write.mockRestore();
    await w.click('Select text (F4)');
    await refused(w, 'The mouse is off', () => w.wheel('Test Bot', 'up'));
  });

  it('refuses a key that the frame does not show, and one whose button lies under a box', async () => {
    const w = await start();
    // "Your bots (1)" is a title, no button.
    for (const [name, label] of [['f5', 'F5'], ['r', 'R'], ['1', '1'], ['ctrl-c', 'Ctrl+C']]) await refused(w, `The frame does not show the key ${label}`, () => w.key(name));
    await w.key('f1');
    await w.see(' Help \u2500');
    for (const [name, label] of [['f1', 'F1'], ['q', 'Q']]) await refused(w, `The frame does not show the key ${label}`, () => w.key(name));
    await w.key('f2');
    await w.see(' Options \u2500');
  });

  it('refuses the keys that no text names and a button does nothing with, and takes those that Help names', async () => {
    const w = await start();
    expect(w.ui.focused).toBeDefined();
    for (const [name, label] of [['home', 'Home'], ['end', 'End'], ['pageup', 'PgUp'], ['pagedown', 'PgDn']]) await refused(w, `The frame does not show the key ${label}`, () => w.key(name));
    for (const name of ['tab', 'shift-tab', 'down', 'up', 'right', 'left']) {
      const before = w.ui.focused;
      await w.key(name);
      expect(w.ui.focused, name).not.toBe(before);
    }
  });

  it('refuses a press of a line that is not there, in both ways', async () => {
    for (const how of ['clicks', 'keys'] as How[]) {
      const w = await start([80, 24], how);
      await refused(w, 'Nothing shows "Colours"', () => w.press('Colours'));
      await endPrograms();
    }
  });

  it('refuses a paste and typing without a field in focus, and gives both to a field', async () => {
    const w = await start();
    await refused(w, 'No field is in focus to paste "a token" into', () => w.paste('a token'));
    await refused(w, 'No field is in focus to type "ab" into', () => w.type('ab'));
    let text = '';
    // The screen has no field yet, so one is drawn in its place.
    (w.ui as unknown as { show: (ui: Ui) => void }).show = (ui) => {
      ui.screen('a field');
      field(ui, 'f', 0, 0, 30, { value: text, onChange: (next) => { text = next; } });
    };
    w.ui.draw(performance.now());
    await w.type('ab');
    await w.paste('a token');
    await w.paste('!');
    expect(text).toBe('aba token!');
  });

  it('finds the Save button of a form, whose look has no brackets, and presses it from a field by its key and by a click', async () => {
    for (const size of SIZES) for (const how of ['keys', 'clicks'] as How[]) {
      const w = await start(size, how);
      let open = true;
      let saved = 0;
      (w.ui as unknown as { show: (ui: Ui) => void }).show = (ui) => {
        ui.screen('a form under test');
        if (!open) return;
        form(ui, 'f', { title: 'A form', h: 1, changed: true, onSave: () => { saved++; open = false; }, onKeep: () => {}, onClose: () => {}, help: { title: 'Help', text: 'A text.' } },
          (x, y, columns) => { field(ui, 'name', x, y, columns, { value: '', autofocus: 2, onChange: () => {} }); });
      };
      (w.program.session.one as unknown as { draw: () => void }).draw();
      await w.see(' A form ');
      expect(w.text()).toMatch(/\u2502 +Save \(F5\) +\[ Keep for later \(F6\) \]/);
      expect(w.ui.typing).toBe(true);
      expect(w.buttons().map((b) => `${b.label} (${b.key})`)).toEqual(['Save (f5)', 'Keep for later (f6)', 'Cancel (esc)', 'Help (f1)']);
      const write = vi.spyOn(w.program.terminal.input, 'write');
      await w.press('Save');
      if (how === 'keys') expect(write.mock.calls.map(([bytes]) => bytes)).toEqual(['\x1b[15~']);
      write.mockRestore();
      expect(saved).toBe(1);
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('presses by its key the button that the window shows, also when an answer has just moved it in a frame that the window does not show yet', async () => {
    for (const size of SIZES) {
      const bot = community({ missing: ['DISCORD_TOKEN'] });
      Object.assign(bot.vars[0], { isSet: false });
      const manager = world([bot]);
      const { client } = manager;
      const request = client.request.bind(client);
      let answer: (() => void) | undefined;
      vi.spyOn(client, 'request').mockImplementation(async (method, path, opts) => {
        if (path.endsWith('/changes/check')) await new Promise<void>((resolve) => { answer = resolve; });
        return request(method, path, opts);
      });
      const w = await home(size, manager);
      await w.press('Fill it in');
      await w.see('Discord token of Community Bot');
      await w.paste(SECRET);
      await pollUntil(() => answer);
      await w.see('Asking the manager what saving does.');
      const { output } = (w.program.session.one as unknown as { terminal: { output: FrameWriter } }).terminal;
      output.setHold(true);
      answer!();
      await pollUntil(() => w.ui.canvas.plainRows().some((row) => row.includes('Save and restart')));
      expect(w.text()).not.toContain('Save and restart');
      const pressed = w.press('Keep for later');
      output.setHold(false);
      await pressed;
      expect(saves(manager)).toEqual([]);
      await w.see('Kept: Discord token.');
      expect(saves(manager)).toEqual([]);
      await endPrograms();
    }
  });

  it('refuses everything once the one screen has gone', async () => {
    const w = await start();
    await w.press('Quit');
    await w.see('+ Bot Manager - ');
    await refused(w, 'The mouse is off', () => w.click('Quit'));
    await refused(w, 'The frame does not show the key Q', () => w.key('q'));
  });

  it('fails a walk that does not start or end where it says', async () => {
    const walk: Walk = { goal: 'nothing', start: 'Your bots (1)', steps: async () => {}, end: 'Your bots (1)' };
    await runWalk(walk, 'keys', [80, 24]);
    await endPrograms();
    await expect(runWalk({ ...walk, start: 'Reboot' }, 'keys', [80, 24])).rejects.toThrow('the walk does not start where it says, at "Reboot"');
    await endPrograms();
    vi.spyOn(Walker.prototype, 'see').mockRejectedValue(new Error('never showed Reboot'));
    await expect(runWalk({ ...walk, end: 'Reboot' }, 'keys', [80, 24])).rejects.toThrow('never showed Reboot');
  });
});

walkCases({
  goal: 'read the help, turn the colours off, and have it so at the next start',
  start: 'Your bots (1)',
  steps: async (w, manager) => {
    await w.press('Help');
    await w.see('Ctrl+C  leave the program at once');
    await w.press('Close');
    await w.gone('Ctrl+C  leave');
    await w.press('Options');
    await w.see('< on >');
    await w.press('Colours');
    await w.see('< off >');
    await w.press('Borders');
    await w.see('< plain characters >');
    await pollUntil(() => manager.options.borders === 'ascii');
    await w.press('Close');
    await w.see('+- Your bots (1) -');
    expect(manager.options).toMatchObject({ colours: 'off', borders: 'ascii', spacing: 'roomy' });
    await w.program.quit();
    const again = await startWalker(w.how, w.program.terminal.real, manager);
    expect(again.text()).toContain('+- Your bots (1) -');
    expect(again.program.terminal.cells.flat().every((c) => c.colour === '')).toBe(true);
    await again.press('Quit');
    return again;
  },
  end: '+ Bot Manager - ',
});

/** The screens that exist, each with the way to it by keys. */
const SCREENS: Array<[name: string, buttons: string[], open: (w: Walker) => Promise<void>]> = [
  ['the home with no bot', ['The manager (0)', 'Add a bot (a)', 'Help (f1)', 'Quit (q)', 'Options (f2)', 'Select text (f4)'], async (w) => { await w.see('no saved secrets'); await w.see('up to date'); }],
  ['Help', ['Close (esc)'], async (w) => { await w.key('f1'); await w.see(' Help \u2500'); }],
  ['Options', ['Close (esc)'], async (w) => { await w.key('f2'); await w.see('< drawn lines >'); }],
];

describe('m10-10b every button of every screen', () => {
  const at = async (size: Size, open: (w: Walker) => Promise<void>, how: How = 'keys') => {
    const w = await startWalker(how, size, new OneManager({ bots: [] }));
    await open(w);
    return w;
  };

  for (const [name, expected, open] of SCREENS) for (const size of SIZES) {
    it(`${name} at ${size.join(' by ')}: a click on a button and its key lead to the same next frame`, async () => {
      const first = await at(size, open);
      const before = first.text();
      const buttons = first.buttons();
      expect(buttons.map((b) => `${b.label} (${b.key})`)).toEqual(expected);
      await endPrograms();
      for (const { label } of buttons) {
        const frames = [];
        for (const how of ['clicks', 'keys'] as How[]) {
          const w = await at(size, open, how);
          // A click gives its button the focus and its key does not, which shows while the home stands under the paused mouse.
          if (label === 'Select text') while (!w.text().includes('> Select text (F4) <')) await w.key('tab');
          await w.press(label);
          await w.settle();
          // A copy: the program draws on while it ends.
          frames.push(w.program.terminal.cells.map((row) => [...row]));
          expect(w.text(), `${label} by ${how} does something`).not.toBe(before);
          await endPrograms();
        }
        expect(frames[0], label).toEqual(frames[1]);
      }
    });

    it(`${name} at ${size.join(' by ')}: no key stands on two buttons`, async () => {
      const w = await at(size, open);
      const keys = w.buttons().map((b) => b.key);
      expect(keys).toEqual([...new Set(keys)]);
      expect(w.ui.problems).toEqual([]);
    });
  }
});
