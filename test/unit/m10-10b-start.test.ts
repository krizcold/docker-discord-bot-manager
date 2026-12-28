import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import http from 'http';
import * as ink from 'ink';
import { Client, SocketError } from '../../src/cli/client';
import type { InkApi } from '../../src/cli/tui/app';
import { PASTE_OFF } from '../../src/cli/tui/codes';
import { screenModes } from '../../src/cli/tui/run';
import { type Failure, OneManager, OPTIONS_PATH } from './one-manager';
import { endPrograms, startProgram, Terminal, tick } from './one-terminal';
import { startWalker } from './one-walk';
import { testSocketPath } from './socket-path';
import { CHILD_TEST_MS, pollUntil, TIME_SCALE } from './wait';

vi.setConfig({ testTimeout: CHILD_TEST_MS });

const modes = screenModes();
const LEAVE = `\x1b[?25h${modes.leave}`;
const GET = `GET ${OPTIONS_PATH}`;
const PUT = `PUT ${OPTIONS_PATH}`;
const PRESENT = '+ Bot Manager - ';
const world = (newScreen: 'on' | 'off') => new OneManager({ bots: [], options: { newScreen } });

const closing: Array<() => Promise<void>> = [];
afterEach(async () => {
  await endPrograms();
  for (const close of closing.splice(0)) await close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function listen(socket: string, answer: http.RequestListener): Promise<void> {
  const server = http.createServer(answer);
  await new Promise<void>((r) => server.listen(socket, () => r()));
  closing.push(() => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }));
}

const BROKE_OFF = "The connection to the manager closed before its whole answer came, so what it did can't be confirmed.";
/** A manager that sends its status and a part of its answer, and then closes the connection. */
const breaksOff: http.RequestListener = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 100 });
  res.write('{"success":true,', () => setTimeout(() => res.destroy(), 50));
};

/** The program with no flag, with Ink's own frames kept out of the terminal, so that only what the program itself writes is in its log. */
async function plainStart(manager: OneManager) {
  let frame = '';
  const terminal = new Terminal([100, 24]);
  const out = Object.assign(new EventEmitter(), { columns: 100, rows: 24, write: (text: string) => { if (text) frame = text; return true; } });
  const api = { ...ink, render: (node: never, options: object) => ink.render(node, { ...options, stdout: out as never, debug: true }) } as unknown as InkApi;
  const from = performance.now();
  const starting = startProgram(manager.client, { terminal, ink: api });
  return { terminal, starting, frame: () => frame, took: async () => { await starting; return performance.now() - from; } };
}

describe('m10-10b the stored option at the start', () => {
  it('on: opens the new screen with no flag, the same frame as --new', async () => {
    const manager = world('on');
    const p = await startProgram(manager.client);
    await p.until('Help (F1)');
    await p.until(() => p.terminal.mouse);
    await tick(60);
    const frame = p.terminal.text();
    await p.quit();
    const flagged = await startWalker('keys', [120, 50], world('off'));
    expect(frame).toBe(flagged.text());
  });

  it('is read before anything is written to the terminal, once when the present program opens', async () => {
    const manager = world('off');
    manager.failNext(GET, 'hangs');
    const { terminal, starting, frame } = await plainStart(manager);
    await tick(300);
    expect([terminal.log, frame()]).toEqual([[], '']);
    expect(manager.requests).toEqual([{ method: 'GET', path: OPTIONS_PATH, body: undefined }]);
    await starting;
    await pollUntil(() => frame().includes(PRESENT));
    expect(manager.count('GET', OPTIONS_PATH)).toBe(1);
  });

  const presents: Array<[what: string, option: 'on' | 'off', failure: Failure | null]> = [
    ['off', 'off', null],
    ['a manager that cannot be reached', 'on', 'no answer'],
    ['a manager that never answers', 'on', 'hangs'],
    ['an answer that cannot be read', 'on', 'unreadable'],
    ['a refusal', 'on', { error: 'The manager is shutting down', status: 503 }],
  ];
  for (const [what, option, failure] of presents) {
    it(`${what}: opens the present program with the bytes of today at both ends`, async () => {
      const manager = world(option);
      if (failure) manager.failNext(GET, failure);
      const { terminal, starting, frame, took } = await plainStart(manager);
      expect(await took(), 'the start does not wait longer than a second for the option').toBeLessThan(1_000 + 500 * TIME_SCALE);
      const p = await starting;
      await pollUntil(() => frame().includes('No bots on this manager.'));
      expect(frame()).toContain(PRESENT);
      expect(p.session.one).toBeNull();
      await tick(60);
      terminal.input.write('q');
      await p.done;
      expect(p.state.ended).toBe('quit');
      expect(terminal.log).toEqual([modes.enter, 'raw on', 'raw off', PASTE_OFF, LEAVE]);
    });
  }

  it('a connection that breaks in the middle of an answer ends the request, and says that the outcome is unknown', async () => {
    const socket = testSocketPath('m10-10b');
    await listen(socket, breaksOff);
    const asked = new Client({ socketPath: socket }).request('GET', OPTIONS_PATH);
    await expect(Promise.race([asked, tick(1_000 * TIME_SCALE).then(() => 'the request never ended')])).rejects.toThrow(new SocketError(BROKE_OFF));
  });

  it('--new opens the new screen with the option off, and when the manager never answers, without a wait', async () => {
    const off = await startProgram(world('off').client, { newScreen: true });
    await off.until('Help (F1)');
    await off.quit();
    const manager = world('off');
    manager.failNext(GET, 'hangs');
    const terminal = new Terminal([120, 50]);
    const starting = startProgram(manager.client, { terminal, newScreen: true });
    expect(terminal.log[0]).toBe(modes.enter);
    await (await starting).until('Help (F1)');
  });
});

interface Ran { code: number; out: string; err: string }

/** dbm with these arguments as a process would run it, on a socket behind which this manager answers, or on one where nobody listens. */
async function dbm(argv: string[], manager: OneManager | http.RequestListener | null, tty = true): Promise<Ran> {
  const socket = testSocketPath('m10-10b');
  if (typeof manager === 'function') await listen(socket, manager);
  else if (manager) {
    await listen(socket, async (req, res) => {
      let text = '';
      for await (const piece of req) text += piece;
      try {
        const r = await manager.client.request(req.method!, req.url!, { body: text ? JSON.parse(text) : undefined });
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
      } catch {
        req.socket.destroy();
      }
    });
  }
  vi.stubEnv('MANAGER_SOCKET', socket);
  let ran: Ran | null = null;
  const said = { out: '', err: '' };
  const { argv: before, stdout: { isTTY } } = process;
  const spies = [
    // The real exit ends the process, so only what stands at the first one counts.
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { ran ??= { code: code ?? 0, ...said }; }) as never),
    vi.spyOn(process.stdout, 'write').mockImplementation(((text: string) => { said.out += text; return true; }) as never),
    vi.spyOn(process.stderr, 'write').mockImplementation(((text: string) => { said.err += text; return true; }) as never),
  ];
  try {
    process.argv = ['node', 'dbm.js', ...argv];
    process.stdout.isTTY = tty;
    vi.resetModules();
    await import('../../src/cli/dbm');
    await pollUntil(() => ran);
    await tick();
  } finally {
    process.argv = before;
    process.stdout.isTTY = isTTY;
    for (const spy of spies) spy.mockRestore();
  }
  return ran!;
}

const ON_LINE = 'Saved. At its next start the terminal program opens on the new screen. To go back: dbm new off, or press Q on the new screen for one visit.\n';
const OFF_LINE = 'Saved. At its next start the terminal program opens on the present screen. To go back: dbm new on, or dbm --new for one visit.\n';

describe('m10-10b dbm new on and dbm new off', () => {
  it('each saves the option and prints one line, and the program then opens as it says', async () => {
    const manager = world('off');
    manager.options.colours = 'off';
    expect(await dbm(['new', 'on'], manager)).toEqual({ code: 0, out: ON_LINE, err: '' });
    expect(manager.requests).toEqual([{ method: 'PUT', path: OPTIONS_PATH, body: { newScreen: 'on' } }]);
    expect(manager.options).toMatchObject({ newScreen: 'on', colours: 'off' });
    const p = await startProgram(manager.client);
    await p.until('Help (F1)');
    await endPrograms();

    expect(await dbm(['new', 'off'], manager)).toEqual({ code: 0, out: OFF_LINE, err: '' });
    expect(manager.options.newScreen).toBe('off');
    const present = await startProgram(manager.client);
    await present.until('Q Quit');
    expect(present.session.one).toBeNull();
  });

  it('prints the stored options as JSON with --json and in a pipe', async () => {
    const manager = world('off');
    for (const [argv, tty] of [[['new', 'on', '--json'], true], [['new', 'on'], false]] as Array<[string[], boolean]>) {
      const { code, out, err } = await dbm(argv, manager, tty);
      expect([code, JSON.parse(out), err]).toEqual([0, { success: true, values: { ...manager.options, newScreen: 'on' } }, '']);
    }
  });

  it('prints the reason of a refusal, says nothing of a save, keeps the option and exits 1', async () => {
    const manager = world('off');
    manager.failNext(PUT, { error: 'The options were not saved: the disk is full' });
    const { code, out, err } = await dbm(['new', 'on'], manager);
    expect([code, err]).toEqual([1, 'dbm: request failed: The options were not saved: the disk is full\n']);
    expect(out).not.toContain('Saved');
    expect(manager.options.newScreen).toBe('off');
  });

  it('says that the manager did not answer, and exits 1, when nobody listens and when the connection breaks', async () => {
    const manager = world('off');
    manager.failNext(PUT, 'no answer');
    for (const at of [null, manager]) {
      const { code, out, err } = await dbm(['new', 'on'], at);
      expect([code, out]).toEqual([1, '']);
      expect(err).toMatch(/^\[Error\] The manager's local socket .+ did not answer \(.+\)\./);
    }
    expect(manager.options.newScreen).toBe('off');
  });

  it('says that the outcome is unknown, with no advice about the socket, and exits 1, when the connection closes within the answer', async () => {
    expect(await dbm(['new', 'on'], breaksOff)).toEqual({ code: 1, out: '', err: `[Error] ${BROKE_OFF}\n` });
  });

  it('says that it can\'t confirm the save, and exits 1, when the answer cannot be read', async () => {
    for (const json of [[], ['--json']]) {
      const manager = world('off');
      manager.failNext(PUT, 'unreadable');
      expect(await dbm(['new', 'on', ...json], manager)).toEqual({ code: 1, out: '', err: 'dbm: can\'t confirm that the option was saved: the manager\'s answer could not be read (dbm api GET /api/manager/terminal-options shows it)\n' });
    }
  });

  it('is in the help text, and new with no on or off is a usage error', async () => {
    expect((await dbm(['--help', 'new'], null)).out).toContain('new on | new off');
    const { code, err } = await dbm(['new'], null);
    expect([code, err]).toEqual([2, "dbm: unknown command: new (try 'dbm --help')\n"]);
  });
});

describe('m10-10b the option in Options', () => {
  it('says in its own row what the program opens from the next start, and changes nothing before it', async () => {
    const manager = world('off');
    const w = await startWalker('clicks', [80, 24], manager);
    await w.press('Options');
    await w.see('  From the next start     < the present screen >');
    await w.press('From the next start');
    await w.see('> From the next start     < the new screen >');
    await w.see('The program opens on this screen the next time it starts.');
    expect(manager.options.newScreen).toBe('on');
    await w.press('From the next start');
    await w.see('The program opens on the present screen the next time it starts.');
    expect(manager.options.newScreen).toBe('off');
    await w.press('Close');
    await w.gone('From the next start');
    expect(w.text()).toContain('Your bots (1)');
  });
});
