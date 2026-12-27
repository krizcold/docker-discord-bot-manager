import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TEST_WAIT_MS } from './wait';
import { WHOLE } from './whole-input';

// M7 lane M2 (decisions 12, 13 and 15): a files bot's backups downloaded into the manager's backups folder and
// restored from an archive there, through the settings routes, with docker exec replaced by a scripted child.

type Script = (call: { args: string[] }, io: { stdout: PassThrough; stderr: PassThrough; stdin: Buffer[]; close: (code: number | null) => void }) => void;

const h = vi.hoisted(() => ({
  bots: {} as Record<string, any>,
  container: 'c1' as string | null | undefined,
  calls: [] as Array<{ args: string[]; stdin: Buffer }>,
  scripts: [] as Script[],
  writeFault: null as string | null,
  onSync: null as null | ((p: string) => void | Promise<void>),
  standIn: undefined as string | undefined,
  synced: [] as string[],
}));

vi.mock('fs', async importOriginal => {
  const real = await importOriginal<typeof import('fs')>();
  const createWriteStream = ((...args: Parameters<typeof real.createWriteStream>) => {
    const ws = real.createWriteStream(...args);
    const code = h.writeFault;
    if (code) {
      const fail = (cb: (err: Error) => void) => setImmediate(() => cb(Object.assign(new Error(`${code}: write failed`), { code })));
      (ws as any)._write = (_c: unknown, _e: unknown, cb: (err: Error) => void) => fail(cb);
      (ws as any)._writev = (_c: unknown, cb: (err: Error) => void) => fail(cb);
    }
    return ws;
  }) as typeof real.createWriteStream;
  const promises = (await import('./flush-fake')).flushMock(real, {
    get standIn() { return h.standIn; },
    sync: p => h.onSync?.(p),
    synced: p => { h.synced.push(p); },
  });
  return { ...real, createWriteStream, promises, default: { ...real, createWriteStream, promises } };
});

vi.mock('../../src/docker/containerManager', () => ({
  getBot: (id: string) => h.bots[id] ?? null,
  runningAppContainer: async () => h.container,
  isShuttingDown: () => false,
  SHUTDOWN_REFUSAL: 'shutting down',
}));

vi.mock('../../src/docker/processStart', () => ({
  startProcess: (_cmd: string, args: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    const got: Buffer[] = [];
    const call = { args: [...args], stdin: Buffer.alloc(0) };
    h.calls.push(call);
    child.stdin.on('data', (d: Buffer) => got.push(d));
    child.stdin.on('finish', () => { call.stdin = Buffer.concat(got); });
    let closed = false;
    let ended = 0;
    let exitCode: number | null = null;
    const onEnd = () => { if (++ended === 2) setImmediate(() => child.emit('close', exitCode)); };
    child.stdout.on('end', onEnd);
    child.stderr.on('end', onEnd);
    const close = (code: number | null) => {
      if (closed) return;
      closed = true;
      exitCode = code;
      child.stdout.end();
      child.stderr.end();
      child.stderr.resume();
    };
    child.kill = () => close(null);
    const script = h.scripts.shift();
    if (!script) throw new Error(`no script for docker ${args.join(' ')}`);
    setImmediate(() => script({ args }, { stdout: child.stdout, stderr: child.stderr, stdin: got, close }));
    return { child };
  },
}));

import { createBotSettingsRoutes } from '../../src/webui/routes/botSettings';
import { FREE_MARGIN_BYTES, botBackupsDir, freeSpace, jobSettled } from '../../src/instance/botBackupFiles';

const router = createBotSettingsRoutes();

async function call(method: string, routePath: string, req: { body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const layer = (router as any).stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
  if (!layer) throw new Error(`no route ${method} ${routePath}`);
  const res: any = { statusCode: 200, headersSent: false };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; res.headersSent = true; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1' }, query: {}, body: req.body ?? {} }, res);
  return { status: res.statusCode, body: res.body };
}

const NAME = 'daily-2026-11-20T04-00-00-000Z';
const ARCHIVE = Buffer.from(Array.from({ length: 200_000 }, (_v, i) => (i * 7) % 256));
const shaOf = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const listScript = (snapshots: unknown[], json = true): Script => (_c, io) => {
  io.stdout.write(JSON.stringify({ success: true, json, snapshots }));
  io.close(0);
};
const snapshot = (bytes = ARCHIVE.length) => ({ name: NAME, kind: 'daily', state: 'complete', bytes, files: 3 });

function exportScript(opts: { bytes?: Buffer; code: number; stderr: string }): Script {
  return (_c, io) => {
    const b = opts.bytes ?? Buffer.alloc(0);
    io.stdout.write(b.subarray(0, 50_000));
    setImmediate(() => {
      io.stdout.write(b.subarray(50_000));
      io.stderr.write(opts.stderr);
      io.close(opts.code);
    });
  };
}

let root: string;
const folder = () => botBackupsDir('b1');
const files = () => (fs.existsSync(folder()) ? fs.readdirSync(folder()).sort() : []);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'm7m2-'));
  process.env.DATA_DIR = root;
  h.bots = { b1: { id: 'b1', displayName: 'Testbot', sanitizedName: 'testbot', sourceUrl: 'https://github.com/x/fully-modular-discord-bot' } };
  h.container = 'c1';
  h.calls = [];
  h.scripts = [];
  h.writeFault = null;
  h.onSync = null;
  h.standIn = path.join(root, 'dir-stand-in');
  h.synced = [];
  vi.spyOn(freeSpace, 'of').mockResolvedValue(100 * 1024 * 1024 * 1024);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  await jobSettled('b1');
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function download(): Promise<{ start: { status: number; body: any }; job: any }> {
  const start = await call('post', '/:id/settings/backups/download', { body: { name: NAME } });
  await jobSettled('b1');
  const read = await call('get', '/:id/settings/backups/download');
  return { start, job: read.body.job };
}

describe('row 22: a download keeps an archive only when it is whole and its sha matches', () => {
  it('a whole archive with the bot\'s sha is kept with its .sha256 file in sha256sum format', async () => {
    const sha = shaOf(ARCHIVE);
    h.scripts.push(listScript([snapshot()]), exportScript({ bytes: ARCHIVE, code: 0, stderr: `${JSON.stringify({ sha256: sha, bytes: ARCHIVE.length })}\n` }));
    const { start, job } = await download();
    expect(start.status).toBe(200);
    expect(h.calls[1].args).toEqual(['exec', 'c1', 'node', '/app/dist/cli/smdb.js', 'backups', 'export', NAME]);
    expect(job.state).toBe('done');
    expect(files()).toEqual([`${NAME}.tar.gz`, `${NAME}.tar.gz.sha256`]);
    expect(fs.readFileSync(path.join(folder(), `${NAME}.tar.gz`)).equals(ARCHIVE)).toBe(true);
    expect(fs.readFileSync(path.join(folder(), `${NAME}.tar.gz.sha256`), 'utf8')).toBe(`${sha}  ${NAME}.tar.gz\n`);
  });

  it('the backups read lists the archive with its sha beside the bot\'s list', async () => {
    const sha = shaOf(ARCHIVE);
    h.scripts.push(listScript([snapshot()]), exportScript({ bytes: ARCHIVE, code: 0, stderr: `${JSON.stringify({ sha256: sha, bytes: ARCHIVE.length })}\n` }));
    await download();
    h.scripts.push((_c, io) => { io.stdout.write(JSON.stringify({ success: true, json: true, snapshots: [snapshot()] })); io.close(0); });
    const listed = await call('get', '/:id/settings/backups');
    expect(listed.status).toBe(200);
    expect(listed.body.folder).toBe('backups/b1/bot-backups');
    expect(listed.body.archives).toEqual([expect.objectContaining({ file: `${NAME}.tar.gz`, bytes: ARCHIVE.length, sha256: sha })]);
    expect(listed.body.job.state).toBe('done');
  });

  it('a non-zero exit leaves no .tar.gz and no .part', async () => {
    const refused = { status: 409, body: { success: false, error: 'The backup differs from its manifest: a.json changed' } };
    h.scripts.push(listScript([snapshot()]), exportScript({ code: 1, stderr: `smdb: the backup ${NAME} was not sent: x\n${JSON.stringify(refused)}\n` }));
    const { job } = await download();
    expect(job.state).toBe('failed');
    expect(job.text).toContain('a.json changed');
    expect(job.text).toContain('Nothing was kept.');
    expect(files()).toEqual([]);
  });

  it('a cut stream leaves no .tar.gz and no .part', async () => {
    const part = ARCHIVE.subarray(0, 60_000);
    h.scripts.push(listScript([snapshot()]), exportScript({ bytes: part, code: 1, stderr: `smdb: socket hang up after 60000 bytes; what was written is not a whole archive\n${JSON.stringify({ status: null, body: null, bytes: 60_000 })}\n` }));
    const { job } = await download();
    expect(job.state).toBe('failed');
    expect(job.text).toContain('cut');
    expect(files()).toEqual([]);
  });

  it('a different sha leaves no .tar.gz and no .part', async () => {
    h.scripts.push(listScript([snapshot()]), exportScript({ bytes: ARCHIVE, code: 0, stderr: `${JSON.stringify({ sha256: 'f'.repeat(64), bytes: ARCHIVE.length })}\n` }));
    const { job } = await download();
    expect(job.state).toBe('failed');
    expect(job.text).toContain('sha256 differs');
    expect(files()).toEqual([]);
  });

  it('a byte count other than the bot\'s leaves no .tar.gz and no .part', async () => {
    h.scripts.push(listScript([snapshot()]), exportScript({ bytes: ARCHIVE, code: 0, stderr: `${JSON.stringify({ sha256: shaOf(ARCHIVE), bytes: ARCHIVE.length + 1 })}\n` }));
    const { job } = await download();
    expect(job.state).toBe('failed');
    expect(files()).toEqual([]);
  });

  it('an exit 0 without a sha line keeps nothing', async () => {
    h.scripts.push(listScript([snapshot()]), exportScript({ bytes: ARCHIVE, code: 0, stderr: '' }));
    const { job } = await download();
    expect(job.state).toBe('failed');
    expect(files()).toEqual([]);
  });

  it('free space below the need refuses before the export runs', async () => {
    (freeSpace.of as any).mockResolvedValue(ARCHIVE.length + FREE_MARGIN_BYTES - 1);
    h.scripts.push(listScript([snapshot()]));
    const start = await call('post', '/:id/settings/backups/download', { body: { name: NAME } });
    expect(start.status).toBe(507);
    expect(start.body.error).toContain('Nothing was copied.');
    expect(h.calls.map(c => c.args.slice(-3))).toEqual([['backups', 'list', '--json']]);
    expect(files()).toEqual([]);
  });

  it('free space that can\'t be read refuses before the export runs and says so', async () => {
    (freeSpace.of as any).mockResolvedValue(null);
    h.scripts.push(listScript([snapshot()]));
    const start = await call('post', '/:id/settings/backups/download', { body: { name: NAME } });
    expect(start.status).toBe(503);
    expect(start.body.success).toBe(false);
    expect(start.body.error).toContain("The free disk space under the manager's data folder can't be read");
    expect(start.body.error).toContain('Nothing was copied.');
    expect(h.calls.map(c => c.args.slice(-3))).toEqual([['backups', 'list', '--json']]);
    expect(files()).toEqual([]);
  });

  it('a leftover .part is removed when the next download starts', async () => {
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(path.join(folder(), 'old.tar.gz.part'), 'half');
    h.scripts.push(listScript([snapshot()]), exportScript({ bytes: ARCHIVE, code: 0, stderr: `${JSON.stringify({ sha256: shaOf(ARCHIVE), bytes: ARCHIVE.length })}\n` }));
    await download();
    expect(files()).toEqual([`${NAME}.tar.gz`, `${NAME}.tar.gz.sha256`]);
  });

  it('a write error while stdout is paused ends the job as failed and removes the .part', async () => {
    h.writeFault = 'ENOSPC';
    h.scripts.push(listScript([snapshot()]), (_c, io) => { io.stdout.write(ARCHIVE.subarray(0, 50_000)); });
    const start = await call('post', '/:id/settings/backups/download', { body: { name: NAME } });
    expect(start.status).toBe(200);
    const ended = await Promise.race([jobSettled('b1').then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), TEST_WAIT_MS))]);
    expect(ended).toBe(true);
    const job = (await call('get', '/:id/settings/backups/download')).body.job;
    expect(job.state).toBe('failed');
    expect(job.text).toContain('could not be written');
    expect(job.text).toContain('ENOSPC');
    expect(files()).toEqual([]);
    h.scripts.push(listScript([snapshot()]), exportScript({ bytes: ARCHIVE, code: 0, stderr: `${JSON.stringify({ sha256: shaOf(ARCHIVE), bytes: ARCHIVE.length })}\n` }));
    h.writeFault = null;
    expect((await download()).job.state).toBe('done');
  });

  it('one download per bot at a time', async () => {
    let release: (() => void) | null = null;
    h.scripts.push(listScript([snapshot()]), (_c, io) => { release = () => io.close(1); });
    const first = await call('post', '/:id/settings/backups/download', { body: { name: NAME } });
    expect(first.status).toBe(200);
    await vi.waitFor(() => expect(release).not.toBeNull());
    const second = await call('post', '/:id/settings/backups/download', { body: { name: NAME } });
    expect(second.status).toBe(409);
    expect(h.calls).toHaveLength(2);
    release!();
  });

  it('refuses an unknown backup, a damaged one and a Postgres bot before any export', async () => {
    h.scripts.push(listScript([]));
    expect((await call('post', '/:id/settings/backups/download', { body: { name: NAME } })).status).toBe(404);
    h.scripts.push(listScript([{ name: NAME, state: 'damaged', bytes: null, cause: 'manifest.json is missing' }]));
    const damaged = await call('post', '/:id/settings/backups/download', { body: { name: NAME } });
    expect(damaged.status).toBe(409);
    expect(damaged.body.error).toContain('manifest.json is missing');
    h.scripts.push(listScript([], false));
    expect((await call('post', '/:id/settings/backups/download', { body: { name: NAME } })).body.error).toContain('Database screen');
    expect(h.calls.every(c => c.args.includes('list'))).toBe(true);
    expect((await call('post', '/:id/settings/backups/download', { body: { name: '--all' } })).status).toBe(400);
    expect(h.calls).toHaveLength(3);
  });
});

describe('NM98: the flush of a downloaded archive is awaited', () => {
  const FILE = `${NAME}.tar.gz`;
  const whole = () => h.scripts.push(listScript([snapshot()]), exportScript({ bytes: ARCHIVE, code: 0, stderr: `${JSON.stringify({ sha256: shaOf(ARCHIVE), bytes: ARCHIVE.length })}\n` }));
  const failSync = (match: (p: string) => boolean) => {
    h.onSync = p => { if (match(p)) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); };
  };

  it.each([
    ['the archive', () => path.join(folder(), `${FILE}.part`), [`${FILE}.part`]],
    ['the folder', () => folder(), [FILE]],
    ['the sha256 file', () => path.join(folder(), `${FILE}.sha256.part`), [FILE, `${FILE}.sha256.part`]],
  ])('while the flush of %s is held, requests are answered and the job still runs', async (_name, target, there) => {
    let release: () => void = () => {};
    let reached = false;
    const gate = new Promise<void>(r => { release = r; });
    h.onSync = p => { if (p === target()) { reached = true; return gate; } };
    whole();
    expect((await call('post', '/:id/settings/backups/download', { body: { name: NAME } })).status).toBe(200);
    await vi.waitFor(() => expect(reached).toBe(true), TEST_WAIT_MS);
    expect((await call('get', '/:id/settings/backups/download')).body.job.state).toBe('running');
    expect((await call('post', '/:id/settings/backups/restore-file', { body: { file: FILE } })).status).toBe(409);
    expect(files()).toEqual(there);
    release();
    await jobSettled('b1');
    expect((await call('get', '/:id/settings/backups/download')).body.job.state).toBe('done');
    expect(files()).toEqual([FILE, `${FILE}.sha256`]);
  });

  it('the archive, its folder, the sha256 file and the folder again are flushed in that order', async () => {
    whole();
    expect((await download()).job.state).toBe('done');
    expect(h.synced).toEqual([path.join(folder(), `${FILE}.part`), folder(), path.join(folder(), `${FILE}.sha256.part`), folder()]);
  });

  it('a flush of the archive that fails keeps nothing and says so', async () => {
    failSync(p => p.endsWith(`${FILE}.part`));
    whole();
    const { job } = await download();
    expect(job).toMatchObject({ state: 'failed', text: `The download of ${NAME} failed: the file could not be synced to disk (EIO). Nothing was kept.` });
    expect(files()).toEqual([]);
  });

  it('a flush of the sha256 file that fails keeps the archive and names the sha', async () => {
    failSync(p => p.endsWith('.sha256.part'));
    whole();
    const { job } = await download();
    expect(job.state).toBe('done');
    expect(job.text).toContain(`${FILE}.sha256 could not be written (EIO). The sha256 is ${shaOf(ARCHIVE)}.`);
    expect(files()).toEqual([FILE]);
  });

  it('a folder that cannot be flushed does not fail the download', async () => {
    failSync(p => p === folder());
    whole();
    expect((await download()).job.state).toBe('done');
    expect(files()).toEqual([FILE, `${FILE}.sha256`]);
  });
});

describe('restore from a file (decision 13)', () => {
  const FILE = `${NAME}.tar.gz`;
  const seed = () => {
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(path.join(folder(), FILE), ARCHIVE);
  };
  const envelope = (status: number | null, body: unknown, code: number): Script => (_c, io) => {
    const wait = () => (io.stdin.reduce((n, b) => n + b.length, 0) >= ARCHIVE.length ? (io.stdout.write(`${JSON.stringify({ status, body })}\n`), io.close(code)) : setTimeout(wait, 5));
    wait();
  };
  async function restore(): Promise<{ start: { status: number; body: any }; job: any }> {
    const start = await call('post', '/:id/settings/backups/restore-file', { body: { file: FILE } });
    await jobSettled('b1');
    return { start, job: (await call('get', '/:id/settings/backups/download')).body.job };
  }

  it('streams the archive on stdin and reads the bot\'s envelope', async () => {
    seed();
    h.scripts.push(envelope(200, { success: true, imported: NAME, reused: false }, 0));
    const { start, job } = await restore();
    expect(start.status).toBe(200);
    expect(h.calls[0].args).toEqual(['exec', '-i', 'c1', ...WHOLE, 'node', '/app/dist/cli/smdb.js', 'backups', 'restore-file']);
    expect(h.calls[0].stdin.equals(ARCHIVE)).toBe(true);
    expect(job.state).toBe('done');
    expect(job.text).toBe(`The bot took ${FILE} as the backup ${NAME} and started its restore.`);
  });

  it('a refusal is failed with the bot\'s text; no answer is can\'t confirm', async () => {
    seed();
    h.scripts.push(envelope(400, { success: false, error: 'The archive holds a link.' }, 1));
    expect((await restore()).job).toMatchObject({ state: 'failed', text: `The bot refused ${FILE}: The archive holds a link.` });
    h.scripts.push(envelope(null, null, 1));
    const { job } = await restore();
    expect(job.state).toBe('unconfirmed');
    expect(job.text).toMatch(/^Can't confirm whether the restore from /);
  });

  it('refuses a name outside the folder or not an archive, and a missing file, before any exec', async () => {
    for (const file of ['../x.tar.gz', 'x.zip', '.tar.gz', 'a/b.tar.gz']) {
      expect((await call('post', '/:id/settings/backups/restore-file', { body: { file } })).status).toBe(400);
    }
    expect((await call('post', '/:id/settings/backups/restore-file', { body: { file: FILE } })).status).toBe(404);
    expect(h.calls).toHaveLength(0);
  });
});

describe('row 21: the download and restore-from-file routes need a running app container', () => {
  for (const routePath of ['/:id/settings/backups/download', '/:id/settings/backups/restore-file']) {
    it(`POST ${routePath}`, async () => {
      h.container = null;
      const off = await call('post', routePath, { body: { name: NAME, file: `${NAME}.tar.gz` } });
      expect(off.status).toBe(409);
      expect(off.body.error).toBe('Start Testbot to change its bot settings.');
      h.container = undefined;
      const unknown = await call('post', routePath, { body: { name: NAME, file: `${NAME}.tar.gz` } });
      expect(unknown.status).toBe(503);
      expect(unknown.body.error).toMatch(/^Can't confirm whether Testbot runs/);
      expect(h.calls).toHaveLength(0);
    });
  }
});
