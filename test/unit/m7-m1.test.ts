import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

const h = vi.hoisted(() => ({
  bots: {} as Record<string, any>,
  container: 'c1' as string | null | undefined,
  calls: [] as Array<{ cmd: string; args: string[]; input: string }>,
  answer: (_call: { args: string[]; input: string }): { code: number | null; stdout?: string; stderr?: string } => ({ code: 0, stdout: '' }),
}));

vi.mock('../../src/docker/containerManager', () => ({
  getBot: (id: string) => h.bots[id] ?? null,
  runningAppContainer: async () => h.container,
}));

vi.mock('../../src/docker/processStart', () => ({
  startProcess: (cmd: string, args: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const stdin = new PassThrough();
    let input = '';
    stdin.on('data', (d: Buffer) => { input += d.toString(); });
    stdin.on('finish', () => {
      const call = { cmd, args: [...args], input };
      h.calls.push(call);
      const a = h.answer(call);
      setImmediate(() => {
        if (a.stdout) child.stdout.emit('data', Buffer.from(a.stdout));
        if (a.stderr) child.stderr.emit('data', Buffer.from(a.stderr));
        child.emit('close', a.code);
      });
    });
    child.stdin = stdin;
    return { child };
  },
}));

import { SETTINGS_ACTIONS, createBotSettingsRoutes, outdatedText } from '../../src/webui/routes/botSettings';
import { readEnvelope, type ConsoleExit } from '../../src/instance/botConsole';

const router = createBotSettingsRoutes();

async function call(method: string, path: string, req: { params?: Record<string, string>; query?: Record<string, unknown>; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`no route ${method} ${path}`);
  const res: any = { statusCode: 200, headersSent: false };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; res.headersSent = true; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1', ...req.params }, query: req.query ?? {}, body: req.body ?? {} }, res);
  return { status: res.statusCode, body: res.body };
}

const envelopeOut = (status: number | null, body: unknown) => `${JSON.stringify({ status, body })}\n`;
const SECRET = 'sekret-value-7f3a9c';

const sampleParams = { repoId: 'repo1', module: 'giveaway' };
const sampleBody: Record<string, unknown> = { name: 'snap-1', credentials: { A: 'x' }, path: 'global/appstore/repos.json', text: '[]', sha: 'abc' };

beforeEach(() => {
  h.bots = { b1: { id: 'b1', displayName: 'Testbot', sanitizedName: 'testbot', sourceUrl: 'https://github.com/x/fully-modular-discord-bot' } };
  h.container = 'c1';
  h.calls = [];
  h.answer = () => ({ code: 0, stdout: envelopeOut(200, { success: true }) });
});
afterEach(() => vi.restoreAllMocks());

describe('row 19: a body goes to the exec stdin, never into the docker argv', () => {
  it('credentials-set: the value is on stdin only', async () => {
    const got = await call('patch', '/:id/settings/credentials/:module', { params: { module: 'giveaway' }, body: { credentials: { API_KEY: SECRET } } });
    expect(got.status).toBe(200);
    expect(h.calls).toHaveLength(1);
    const c = h.calls[0];
    expect(c.cmd).toBe('docker');
    expect(c.args).toEqual(['exec', '-i', 'c1', 'node', '/app/dist/cli/smdb.js', 'appstore', 'credentials-set', 'giveaway', '--stdin']);
    expect(c.args.join(' ')).not.toContain(SECRET);
    expect(JSON.parse(c.input)).toEqual({ credentials: { API_KEY: SECRET } });
  });
  it('repo-add and repo-set: the GitHub token is on stdin only', async () => {
    await call('post', '/:id/settings/repos', { body: { name: 'r', url: 'https://github.com/a/b', githubToken: SECRET } });
    await call('patch', '/:id/settings/repos/:repoId', { params: { repoId: 'repo1' }, body: { githubToken: SECRET } });
    expect(h.calls).toHaveLength(2);
    for (const c of h.calls) {
      expect(c.args.join(' ')).not.toContain(SECRET);
      expect(c.args).toContain('-i');
      expect(c.input).toContain(SECRET);
    }
  });
  it('a read sends no stdin and no -i', async () => {
    await call('get', '/:id/settings/credentials');
    expect(h.calls[0].args).toEqual(['exec', 'c1', 'node', '/app/dist/cli/smdb.js', 'appstore', 'credentials']);
    expect(h.calls[0].input).toBe('');
  });
  it('a route word that starts with "-" is refused before any exec', async () => {
    const got = await call('delete', '/:id/settings/repos/:repoId', { params: { repoId: '--body' } });
    expect(got.status).toBe(400);
    expect(h.calls).toHaveLength(0);
  });
});

describe('row 20: the envelope classes', () => {
  const exit = (code: number | null, stdout: string, stderr = ''): ConsoleExit => ({ code, stdout, stderr, timedOut: false, capped: false });
  it('200 with success true and exit 0 is done', () => {
    expect(readEnvelope(exit(0, envelopeOut(200, { success: true, x: 1 })), 1000)).toEqual({ kind: 'done', body: { success: true, x: 1 } });
  });
  it('409 with success false is refused', () => {
    expect(readEnvelope(exit(1, envelopeOut(409, { success: false, error: 'changed meanwhile' })), 1000)).toEqual({ kind: 'refused', status: 409, error: 'changed meanwhile' });
  });
  it('202 with success false, 500 and no answer are can\'t confirm', () => {
    expect(readEnvelope(exit(1, envelopeOut(202, { success: false, error: 'not confirmed' })), 1000).kind).toBe('unconfirmed');
    expect(readEnvelope(exit(1, envelopeOut(500, { success: false, error: 'boom' })), 1000).kind).toBe('unconfirmed');
    expect(readEnvelope(exit(1, envelopeOut(null, null), 'smdb: no whole answer came'), 1000).kind).toBe('unconfirmed');
    expect(readEnvelope(exit(1, ''), 1000).kind).toBe('unconfirmed');
    expect(readEnvelope({ ...exit(null, ''), timedOut: true }, 1000).kind).toBe('unconfirmed');
  });
  it('exit 2 with "unknown command" gives the update-the-bot text through the route', async () => {
    h.answer = () => ({ code: 2, stderr: "smdb: unknown command: keyfiles list (try 'smdb --help')\n" });
    const got = await call('get', '/:id/settings/keyfiles');
    expect(got.status).toBe(409);
    expect(got.body.error).toBe(outdatedText('files that hold keys'));
    expect(got.body.error).toBe("This bot's version has no files that hold keys yet; update the bot.");
  });
  it('the routes answer done 200, refused with the bot status, can\'t confirm 502', async () => {
    h.answer = () => ({ code: 1, stdout: envelopeOut(400, { success: false, error: 'bad key' }) });
    expect((await call('patch', '/:id/settings/credentials/:module', { params: sampleParams, body: { credentials: {} } })).status).toBe(400);
    h.answer = () => ({ code: 1, stdout: envelopeOut(500, { success: false, error: 'disk' }) });
    const unsure = await call('patch', '/:id/settings/credentials/:module', { params: sampleParams, body: { credentials: {} } });
    expect(unsure.status).toBe(502);
    expect(unsure.body.cantConfirm).toBe(true);
    expect(unsure.body.error).toMatch(/^Can't confirm whether the module credentials changed/);
  });
});

describe('fix wave 2: a 2xx success with a bad exit', () => {
  const exit = (code: number | null, stdout: string, stderr = ''): ConsoleExit => ({ code, stdout, stderr, timedOut: false, capped: false });
  it('is can\'t confirm for a verb that made its change', () => {
    expect(readEnvelope(exit(1, envelopeOut(200, { success: true })), 1000).kind).toBe('unconfirmed');
    expect(readEnvelope(exit(null, envelopeOut(200, { success: true })), 1000).kind).toBe('unconfirmed');
  });
  it('a credentials save the bot stored, then an exec that ended with exit 1, answers can\'t confirm through the route', async () => {
    h.answer = () => ({ code: 1, stdout: envelopeOut(200, { success: true }) });
    const got = await call('patch', '/:id/settings/credentials/:module', { params: sampleParams, body: { credentials: { A: 'x' } } });
    expect(got.status).toBe(502);
    expect(got.body.cantConfirm).toBe(true);
    expect(got.body.error).toMatch(/^Can't confirm whether the module credentials changed: the bot answered that it was done, but its command ended with exit code 1/);
  });
  it('a restore while another backup\'s restore runs stays refused; the same backup already running is done', async () => {
    const other = { success: true, state: 'running', name: 'hourly-1', note: 'A restore of hourly-1 is already running.' };
    h.answer = () => ({ code: 1, stdout: envelopeOut(202, other), stderr: 'smdb: A restore of hourly-1 is already running.\n' });
    const refusedGot = await call('post', '/:id/settings/backups/restore', { body: { name: 'snap-1' } });
    expect(refusedGot.status).toBe(409);
    expect(refusedGot.body.refused).toBe(true);
    expect(refusedGot.body.error).toBe('A restore of hourly-1 is already running.');
    h.answer = () => ({ code: 0, stdout: envelopeOut(202, { ...other, name: 'snap-1' }) });
    const same = await call('post', '/:id/settings/backups/restore', { body: { name: 'snap-1' } });
    expect(same.status).toBe(200);
    expect(same.body.answer.name).toBe('snap-1');
  });
});

describe('fix wave 2: the installed modules read', () => {
  it('runs appstore installed --json and answers its modules', async () => {
    h.answer = () => ({ code: 0, stdout: JSON.stringify({ success: true, modules: [{ name: 'giveaway', installedFrom: 'r1', version: '1.0.0' }] }) });
    const got = await call('get', '/:id/settings/installed');
    expect(got.status).toBe(200);
    expect(h.calls[0].args).toEqual(['exec', 'c1', 'node', '/app/dist/cli/smdb.js', 'appstore', 'installed', '--json']);
    expect(got.body.answer.modules).toEqual([{ name: 'giveaway', installedFrom: 'r1', version: '1.0.0' }]);
  });
});

describe('row 21: every settings route needs a running app container', () => {
  for (const { method, path } of SETTINGS_ACTIONS) {
    it(`${method.toUpperCase()} ${path}: 409 Start when none runs, can't confirm when docker does not answer`, async () => {
      const req = { params: sampleParams, query: { path: 'global/appstore/repos.json' }, body: sampleBody };
      h.container = null;
      const stopped = await call(method, path, req);
      expect(stopped.status).toBe(409);
      expect(stopped.body.error).toBe('Start Testbot to change its bot settings.');
      h.container = undefined;
      const unknown = await call(method, path, req);
      expect(unknown.status).toBe(503);
      expect(unknown.body.cantConfirm).toBe(true);
      expect(unknown.body.error).toMatch(/^Can't confirm whether Testbot runs/);
      expect(h.calls).toHaveLength(0);
    });
  }
});

describe('row 26: the log lines of a credentials save hold no value and no other key', () => {
  it('done, refused and can\'t confirm', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    const body = { credentials: { API_KEY: SECRET, OTHER_KEY_NAME: null } };
    const answers = [
      { code: 0, stdout: envelopeOut(200, { success: true, credentials: { OTHER_KEY_NAME: 'set' } }) },
      { code: 1, stdout: envelopeOut(400, { success: false, error: `bad value ${SECRET} for OTHER_KEY_NAME` }) },
      { code: 1, stdout: envelopeOut(500, { success: false, error: `${SECRET} OTHER_KEY_NAME` }) },
    ];
    for (const a of answers) {
      h.answer = () => a;
      await call('patch', '/:id/settings/credentials/:module', { params: sampleParams, body });
    }
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).toMatch(/^\[Settings\] Testbot credentials-set: /);
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain('OTHER_KEY_NAME');
      expect(line).not.toContain('API_KEY');
    }
  });
});
