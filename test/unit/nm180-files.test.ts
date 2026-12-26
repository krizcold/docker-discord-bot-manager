import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm180-files-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.ENV_ENCRYPTION_KEY;
  return { dir };
});

import * as fs from 'fs';
import * as path from 'path';
import type { ActionResult, Bot } from '../../src/cli/tui/api';
import type { BotSource } from '../../src/cli/tui/database';
import { ManagerFollow, ManagerScreen } from '../../src/cli/tui/manager';
import { Session } from '../../src/cli/tui/session';
import { StateScreen } from '../../src/cli/tui/statescreen';
import * as configFileManager from '../../src/config/configFileManager';
import { stageFileKeepingOwner } from '../../src/config/storeFile';
import { getEnvPath } from '../../src/git/repoManager';
import { fake, noAnswer, refused, Reply } from './m2-fake';
import { mainBot, migrateBody, stateInfo } from './m4-fake';
import { pollUntil } from './wait';

afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });
afterEach(() => { vi.restoreAllMocks(); });

const settle = () => new Promise((r) => setTimeout(r, 50));

describe('NM180 the State screen', () => {
  const STATE = '/api/bots/b1/maintenance';
  const MIGRATE = '/api/bots/b1/migrate';
  const NO_ANSWER = "No answer from the manager, so the bot's state can't be shown (connect ECONNREFUSED 127.0.0.1:8080).";

  function stateScreen() {
    const at = {
      bot: mainBot() as Bot | undefined,
      state: (): Reply | Promise<Reply> => stateInfo(),
      migrate: (): Reply | Promise<Reply> => migrateBody(),
    };
    const f = fake().on('GET', STATE, () => at.state()).on('GET', MIGRATE, () => at.migrate());
    let send: (msg: { type: string; data: unknown }) => void = () => undefined;
    // A socket that is closing still hands over the frames that were on their way.
    (f.client as unknown as { openWs: unknown }).openWs = (onMessage: typeof send) => {
      send = onMessage;
      return { close: () => undefined };
    };
    const reports: ActionResult[] = [];
    const source: BotSource = { bot: () => at.bot, list: { bots: [], readAt: null, error: null } };
    const screen = new StateScreen(f.client, () => undefined, 'b1', source, (r) => reports.push(r), 'bot', { limitMs: 60_000, timeZone: 'UTC' });
    const reads = (p = STATE) => f.calls.filter((c) => c.path === p).length;
    const view = () => screen.view(200, 60);
    const text = () => view().body.join('\n');
    const open = async (shown: string) => {
      screen.open();
      await pollUntil(() => text().includes(shown));
      await settle();
    };
    return { at, screen, reports, reads, view, text, open, emit: (type: string, data: Record<string, unknown>) => send({ type, data: { id: 'b1', ...data } }) };
  }
  const later = () => mainBot({ maintenance: { state: 'off', settled: true } }) as Bot;

  it('keeps the form when the read after a state event fails', async () => {
    const s = stateScreen();
    await s.open('M Migrate to Postgres');
    s.at.state = () => noAnswer();
    s.emit('bot:maintenance', { text: 'The bot is off.', notify: true });
    await pollUntil(() => s.reads() === 2);
    await settle();
    expect(s.text()).toContain('State: Running.');
    expect(s.text()).not.toContain(NO_ANSWER);
    expect(s.view().notice).toBe('The bot is off.');
  });

  it('says that the manager did not answer when the read after a migration event fails', async () => {
    const s = stateScreen();
    await s.open('M Migrate to Postgres');
    s.at.state = () => noAnswer();
    s.emit('bot:migrate', { text: 'The migration to Postgres finished.', final: true, migrateLast: { outcome: 'done' } });
    await pollUntil(() => s.text().includes(NO_ANSWER));
    expect(s.text()).not.toContain('State: Running.');
  });

  it('takes nothing from an event of another kind', async () => {
    const s = stateScreen();
    await s.open('M Migrate to Postgres');
    s.emit('bot:backup', { text: 'A backup is done.' });
    await settle();
    expect(s.view().notice).toBeUndefined();
    expect(s.reads()).toBe(1);
  });

  it('takes nothing from an event that arrives after it was closed', async () => {
    const s = stateScreen();
    await s.open('M Migrate to Postgres');
    s.screen.close();
    s.emit('bot:migrate', { text: 'The migration to Postgres finished.', final: true, migrateLast: { outcome: 'done' } });
    s.emit('bot:maintenance', { text: 'The bot is off.', notify: true });
    await settle();
    expect(s.reports).toEqual([]);
    expect(s.screen.notice).toBeNull();
    expect(s.reads()).toBe(1);
  });

  it('shows why the last read failed, and reads again at the next list read until one succeeds', async () => {
    const s = stateScreen();
    s.at.state = () => refused(500, { success: false, error: 'the record cannot be read' });
    await s.open('the record cannot be read');
    s.at.bot = later();
    s.at.state = () => noAnswer();
    s.screen.listRead();
    await pollUntil(() => s.reads() === 2);
    await settle();
    expect(s.text()).toContain(NO_ANSWER);
    expect(s.text()).not.toContain('the record cannot be read');
    expect(s.reads(MIGRATE)).toBe(0);
    s.at.state = () => stateInfo({ state: 'off', summary: 'State: Off.' });
    s.screen.listRead();
    await pollUntil(() => s.text().includes('State: Off.'));
  });

  it('keeps the newer migration state when the answer to an older read arrives last', async () => {
    const s = stateScreen();
    let answer: (r: Reply) => void = () => undefined;
    s.at.migrate = () => new Promise<Reply>((r) => { answer = r; });
    await s.open('State: Running.');
    await pollUntil(() => s.reads(MIGRATE) === 1);
    s.at.migrate = () => migrateBody({ to: 'file' });
    s.emit('bot:migrate', { text: 'The migration to Postgres finished.', final: true, migrateLast: { outcome: 'done' } });
    await pollUntil(() => s.text().includes('Migrate to JSON files'));
    answer(migrateBody());
    await settle();
    expect(s.text()).toContain('Migrate to JSON files');
    expect(s.text()).not.toContain('Migrate to Postgres');
  });

  it('does not read a state again that it shows, when a newer read overtook the migration part of that read', async () => {
    const s = stateScreen();
    await s.open('M Migrate to Postgres');
    const answers: Array<(r: Reply) => void> = [];
    s.at.migrate = () => new Promise<Reply>((r) => { answers.push(r); });
    s.at.bot = later();
    s.screen.listRead();
    await pollUntil(() => answers.length === 1);
    s.emit('bot:migrate', { text: 'Copying guild 1 of 3.', final: false });
    await pollUntil(() => answers.length === 2);
    for (const a of answers) a(migrateBody());
    await settle();
    expect(s.reads()).toBe(3);
    s.screen.listRead();
    await settle();
    expect(s.reads()).toBe(3);
  });

  it('quits on Q for a bot that is no longer in the list, and on no other letter', () => {
    const s = stateScreen();
    s.at.bot = undefined;
    expect(s.view().keys).toBe('Esc Back  Q Quit');
    expect(s.screen.key('q', {})).toEqual({ quit: true });
    expect(s.screen.key('Q', {})).toEqual({ quit: true });
    expect(s.screen.key('x', {})).toBeUndefined();
    expect(s.screen.key('', { upArrow: true })).toBeUndefined();
  });
});

describe('NM180 the log of a manager update', () => {
  it('Down after one Up goes back to the last line, and Down at the end stays there', () => {
    const session = new Session(fake().client);
    const follow = new ManagerFollow(session, null);
    follow.lines = Array.from({ length: 30 }, (_, i) => `row ${i + 1}.`);
    session.managerFollow = follow;
    const screen = new ManagerScreen(session);
    screen.key('l', {});
    const rows = () => screen.view(80, 12).body.filter((l) => l.startsWith('row '));
    const end = rows();
    expect(end[end.length - 1]).toBe('row 30.');
    screen.key('', { upArrow: true });
    expect(rows().pop()).toBe('row 29.');
    screen.key('', { downArrow: true });
    expect(rows()).toEqual(end);
    screen.key('', { downArrow: true });
    expect(rows()).toEqual(end);
  });
});

describe('NM180 the config file store', () => {
  const storeOf = (botId: string) => path.join(getEnvPath(botId), 'configFiles.json');
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('a body that no longer decrypts reads as empty, and a save that leaves its file out keeps it as it was, on or off', () => {
    fs.mkdirSync(getEnvPath('b1'), { recursive: true });
    fs.writeFileSync(storeOf('b1'), JSON.stringify({
      files: [
        { path: '/app/on.json', body: 'lost-1', enabled: true },
        { path: '/app/off.json', body: 'lost-2', enabled: false },
        { path: '/app/again.json', body: 'lost-3', enabled: true },
      ],
    }));
    expect(configFileManager.getConfigFiles('b1').map((f) => f.body)).toEqual(['', '', '']);

    configFileManager.setConfigFiles('b1', [{ path: '/app/again.json', body: '{"typed":"again"}' }]);
    const stored = JSON.parse(fs.readFileSync(storeOf('b1'), 'utf-8')).files;
    expect(stored.slice(1)).toEqual([
      { path: '/app/on.json', body: 'lost-1', enabled: true },
      { path: '/app/off.json', body: 'lost-2', enabled: false },
    ]);
    expect(configFileManager.getConfigFilesWithStatus('b1')).toEqual({
      files: [
        { path: '/app/again.json', body: '{"typed":"again"}', enabled: true },
        { path: '/app/on.json', body: '', enabled: true },
        { path: '/app/off.json', body: '', enabled: false },
      ],
      undecryptable: ['/app/on.json', '/app/off.json'],
      corrupt: false,
    });
  });

  it('the hash of a text is its SHA-256', () => {
    expect(configFileManager.textHash('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('the mounts of a build match the same files in any order, and a file that is off does not count', () => {
    const file = (name: string, enabled = true) => ({ path: `/app/${name}.json`, body: '{}', enabled });
    const built = ['/app/b.json:default', '/app/a.json:default'];
    expect(configFileManager.mountsMatch([...built], [file('a'), file('b')])).toBe(true);
    expect(configFileManager.mountsMatch([...built].reverse(), [file('b'), file('a')])).toBe(true);
    expect(configFileManager.mountsMatch([...built], [file('a'), file('b'), file('c', false)])).toBe(true);
    expect(configFileManager.mountsMatch([...built], [file('a'), file('b'), file('c')])).toBe(false);
  });

  it('a file whose own name reads like the mark of a build changes nothing for the file its name begins with', () => {
    const files = ['/app/a', '/app/a:ro (own text).json'].map((p) => ({ path: p, body: '{}' }));
    expect(configFileManager.mountsMatch(configFileManager.mountKeys(files), files)).toBe(true);
  });
});

describe('NM180 a staged file whose temporary file is gone', () => {
  it('fails to be put in place and logs no failed removal', () => {
    const target = path.join(h.dir, 'staged.yml');
    const staged = stageFileKeepingOwner(target, 'services: {}\n');
    fs.unlinkSync(`${target}.tmp`);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => staged.put()).toThrow(/ENOENT/);
    expect(logged).not.toHaveBeenCalled();
    expect(fs.existsSync(target)).toBe(false);
  });
});
