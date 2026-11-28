import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// M7 row 23 [linux]: a download through the real process start, with `docker` on PATH replaced by a script that
// answers as the bot's smdb does: `backups export` writes a gzip tar of a snapshot folder made by the system tar and
// prints its sha on stderr. The archive the manager keeps must list with `tar -tzf` and pass `sha256sum -c`.
// The same check against a real bot container is computer 1's live step.

const h = vi.hoisted(() => ({ bots: {} as Record<string, any> }));

vi.mock('../../src/docker/containerManager', () => ({
  getBot: (id: string) => h.bots[id] ?? null,
  runningAppContainer: async () => 'c1',
  isShuttingDown: () => false,
  SHUTDOWN_REFUSAL: 'shutting down',
}));

import { createBotSettingsRoutes } from '../../src/webui/routes/botSettings';
import { botBackupsDir, jobSettled } from '../../src/instance/botBackupFiles';

const tools = process.platform === 'linux' && ['tar', 'sha256sum', 'stat'].every(t => {
  try {
    execFileSync('sh', ['-c', `command -v ${t}`]);
    return true;
  } catch {
    return false;
  }
});

const NAME = 'daily-2026-11-20T04-00-00-000Z';
const FAKE_DOCKER = `#!/bin/sh
verb="$6"
if [ "$verb" = list ]; then printf '%s' "$M7_LIST_JSON"; exit 0; fi
if [ "$verb" = export ]; then
  tar -czf "$M7_WORK/out.tgz" -C "$M7_SNAPS" "$7" || exit 1
  cat "$M7_WORK/out.tgz"
  printf '{"sha256":"%s","bytes":%s}\\n' "$(sha256sum "$M7_WORK/out.tgz" | cut -d' ' -f1)" "$(stat -c %s "$M7_WORK/out.tgz")" >&2
  exit 0
fi
echo "smdb: unknown command: $*" >&2
exit 2
`;

describe.skipIf(!tools)('row 23 [linux]: a downloaded archive lists with tar and passes sha256sum -c', () => {
  let root: string;
  let oldPath: string | undefined;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'm7m2linux-'));
    const bin = path.join(root, 'bin');
    const snaps = path.join(root, 'snaps');
    const snap = path.join(snaps, NAME);
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(snap, 'guilds'), { recursive: true });
    fs.mkdirSync(path.join(root, 'work'));
    fs.writeFileSync(path.join(snap, 'guilds', 'a.json'), JSON.stringify({ x: 'y'.repeat(5000) }));
    fs.writeFileSync(path.join(snap, 'manifest.json'), JSON.stringify({ format: 1, name: NAME }));
    fs.writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
    oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.DATA_DIR = path.join(root, 'data');
    process.env.M7_SNAPS = snaps;
    process.env.M7_WORK = path.join(root, 'work');
    process.env.M7_LIST_JSON = JSON.stringify({ success: true, json: true, snapshots: [{ name: NAME, state: 'complete', bytes: 6000 }] });
    h.bots = { b1: { id: 'b1', displayName: 'Testbot', sourceUrl: 'https://github.com/x/fully-modular-discord-bot' } };
  });
  afterAll(() => {
    process.env.PATH = oldPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps the archive and its .sha256 file', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const router = createBotSettingsRoutes();
    const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/settings/backups/download' && l.route.methods.post);
    const res: any = { statusCode: 200, headersSent: false };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: unknown) => { res.body = b; res.headersSent = true; return res; };
    await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1' }, query: {}, body: { name: NAME } }, res);
    expect(res.statusCode).toBe(200);
    await jobSettled('b1');
    const dir = botBackupsDir('b1');
    expect(fs.readdirSync(dir).sort()).toEqual([`${NAME}.tar.gz`, `${NAME}.tar.gz.sha256`]);
    const listed = execFileSync('tar', ['-tzf', `${NAME}.tar.gz`], { cwd: dir }).toString().split('\n').filter(Boolean).sort();
    expect(listed).toEqual([`${NAME}/`, `${NAME}/guilds/`, `${NAME}/guilds/a.json`, `${NAME}/manifest.json`]);
    expect(execFileSync('sha256sum', ['-c', `${NAME}.tar.gz.sha256`], { cwd: dir }).toString()).toContain(`${NAME}.tar.gz: OK`);
  });
});
