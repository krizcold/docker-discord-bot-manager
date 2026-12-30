import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const NAME = 'daily-2026-11-20T04-00-00-000Z';
const ARCHIVE = Buffer.from('a whole archive');
const SHA = createHash('sha256').update(ARCHIVE).digest('hex');

const h = vi.hoisted(() => ({
  standIn: undefined as string | undefined,
  /** The mode each file was created with; Windows keeps no such mode on the disk. */
  modes: {} as Record<string, number | undefined>,
  answers: [] as Array<{ out: string | Buffer; err: string }>,
}));

vi.mock('fs', async importOriginal => {
  const real = await importOriginal<typeof import('fs')>();
  const created = (file: unknown, options: any) => { h.modes[String(file).split(/[\\/]/).pop()!] = options?.mode; };
  const writeFileSync = ((...args: Parameters<typeof real.writeFileSync>) => {
    created(args[0], args[2]);
    return real.writeFileSync(...args);
  }) as typeof real.writeFileSync;
  const createWriteStream = ((...args: Parameters<typeof real.createWriteStream>) => {
    created(args[0], args[1]);
    return real.createWriteStream(...args);
  }) as typeof real.createWriteStream;
  const promises = (await import('./flush-fake')).flushMock(real, { get standIn() { return h.standIn; } });
  return { ...real, writeFileSync, createWriteStream, promises, default: { ...real, writeFileSync, createWriteStream, promises } };
});

vi.mock('../../src/docker/containerManager', () => ({
  getBot: () => ({ id: 'b1', displayName: 'Testbot', sanitizedName: 'testbot', sourceUrl: 'https://github.com/x/fully-modular-discord-bot' }),
  runningAppContainer: async () => 'c1',
  isShuttingDown: () => false,
  SHUTDOWN_REFUSAL: 'shutting down',
}));

vi.mock('../../src/docker/processStart', () => ({
  startProcess: () => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    let ended = 0;
    const onEnd = () => { if (++ended === 2) setImmediate(() => child.emit('close', 0)); };
    child.stdout.on('end', onEnd);
    child.stderr.on('end', onEnd);
    const answer = h.answers.shift()!;
    setImmediate(() => {
      child.stdout.end(answer.out);
      child.stderr.end(answer.err);
      child.stderr.resume();
    });
    return { child };
  },
}));

import { createBotSettingsRoutes } from '../../src/webui/routes/botSettings';
import { botBackupsDir, freeSpace, jobSettled } from '../../src/instance/botBackupFiles';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nm231-shamode-'));
  process.env.DATA_DIR = root;
  h.standIn = path.join(root, 'dir-stand-in');
  h.modes = {};
  vi.spyOn(freeSpace, 'of').mockResolvedValue(100 * 1024 * 1024 * 1024);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('NM231 the files of a downloaded backup', () => {
  it('the archive and its sha256 file can be read only by the user the manager runs as', async () => {
    h.answers = [
      { out: JSON.stringify({ success: true, json: true, snapshots: [{ name: NAME, kind: 'daily', state: 'complete', bytes: ARCHIVE.length, files: 1 }] }), err: '' },
      { out: ARCHIVE, err: `${JSON.stringify({ sha256: SHA, bytes: ARCHIVE.length })}\n` },
    ];
    const layer = (createBotSettingsRoutes() as any).stack.find((l: any) => l.route?.path === '/:id/settings/backups/download' && l.route.methods.post);
    const res: any = { statusCode: 200 };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: unknown) => { res.body = b; return res; };
    await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1' }, query: {}, body: { name: NAME } }, res);
    expect(res.statusCode).toBe(200);
    await jobSettled('b1');
    const kept = [`${NAME}.tar.gz`, `${NAME}.tar.gz.sha256`];
    expect(fs.readdirSync(botBackupsDir('b1')).sort()).toEqual(kept);
    expect(kept.map(f => h.modes[`${f}.part`])).toEqual([0o600, 0o600]);
    if (process.platform !== 'win32') expect(kept.map(f => fs.statSync(path.join(botBackupsDir('b1'), f)).mode & 0o777)).toEqual([0o600, 0o600]);
  });
});
