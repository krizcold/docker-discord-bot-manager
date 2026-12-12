import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil } from './wait';

// One model of a json-file log that docker's reader stops at: `--tail k` starting after the damaged line reads
// to the end; one starting at or before it reads the lines up to it and skips the rest of the file. Each entry
// goes to the stream the container wrote it on, as `docker logs` prints it.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm60-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  type Line = { ts: string; msg: string; err?: boolean; partial?: boolean };
  return {
    dir,
    logs: {} as Record<string, { pre: Line[]; post: Line[]; damaged: boolean; afterRead?: (k: number, nth: number) => void; count?: number; cliErr?: string; cliFirst?: boolean }>,
    reads: [] as string[][],
    buffers: [] as Array<number | undefined>,
    spawned: [] as string[][],
    helper: 'exited 1',
  };
});

type Line = { ts: string; msg: string; err?: boolean; partial?: boolean };
const FRACTIONS = ['1', '2', '3', '4', '5', '6', '9', '91', '93', '95', '97', '99'];
const ts = (i: number) => `2026-12-01T10:00:05.${FRACTIONS[i]}Z`;
const e = (i: number): Line => ({ ts: ts(i), msg: `line e${i}` });
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, j) => e(a + j));

function answer(args: string[]): { stdout: string; stderr: string } {
  if (args[0] === 'container' && args[1] === 'inspect') return { stdout: h.helper, stderr: '' };
  if (args[0] !== 'logs') return { stdout: '', stderr: '' };
  h.reads.push(args);
  const log = h.logs[args[args.length - 1]];
  if (!log) return { stdout: '', stderr: '' };
  const at = args.indexOf('--tail');
  const k = at < 0 ? Infinity : Number(args[at + 1]);
  const total = log.pre.length + (log.damaged ? 1 : 0) + log.post.length;
  const start = Math.max(0, total - k);
  const lines = !log.damaged ? [...log.pre, ...log.post].slice(start)
    : start > log.pre.length ? log.post.slice(start - log.pre.length - 1) : log.pre.slice(start);
  log.count = (log.count ?? 0) + 1;
  log.afterRead?.(k, log.count);
  const stamped = args.includes('--timestamps');
  // Docker gives every partial entry of one line the time of its first (moby copier.go partialTS).
  const stampOf = new Map<Line, string>();
  let run: string | null = null;
  for (const l of [...log.pre, ...log.post]) { stampOf.set(l, run ?? l.ts); run = l.partial ? stampOf.get(l)! : null; }
  const text = (ls: Line[]) => ls.map((l) => (stamped ? `${stampOf.get(l)} ${l.msg}` : l.msg) + (l.partial ? '' : '\n')).join('').replace(/\n$/, '');
  const stderr = text(lines.filter((l) => l.err));
  const cli = log.cliErr;
  return { stdout: text(lines.filter((l) => !l.err)), stderr: !cli ? stderr : log.cliFirst ? cli + (stderr ? `\n${stderr}` : '') : (stderr ? `${stderr}\n` : '') + cli };
}

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const util = await import('util');
  const execFileSync = (_f: string, args: string[]) => answer(args).stdout;
  const execFile: any = (_f: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (args[0] === 'logs') h.buffers.push(typeof opts === 'object' ? opts?.maxBuffer : undefined);
    let out = { stdout: '', stderr: '' };
    try { out = answer(args); } catch (err) { queueMicrotask(() => done(err, '', '')); return; }
    queueMicrotask(() => done(null, out.stdout, out.stderr));
  };
  execFile[util.promisify.custom] = (f: string, args: string[], opts: any) =>
    new Promise((resolve, reject) => execFile(f, args, opts ?? {}, (err: unknown, stdout: string, stderr: string) => (err ? reject(err) : resolve({ stdout, stderr }))));
  const exec = (_cmd: string, opts: any, cb?: any) => (typeof opts === 'function' ? opts : cb)(null, { stdout: '', stderr: '' });
  const spawn = (_c: string, args: string[]) => {
    h.spawned.push(args);
    const out = answer(args);
    const script = `process.stdout.write(${JSON.stringify(out.stdout ? out.stdout + '\n' : '')});process.stderr.write(${JSON.stringify(out.stderr ? out.stderr + '\n' : '')})`;
    return real.spawn(process.execPath, ['-e', script]);
  };
  const mod = { ...real, exec, execFile, execFileSync, spawn };
  return { ...mod, default: mod };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as dockerClient from '../../src/docker/dockerClient';
import * as containerManager from '../../src/docker/containerManager';
import { pipeContainerLogs } from '../../src/webui/logStream';
import { containerFrameLine } from '../../src/cli/tui/api';
import * as selfUpdate from '../../src/manager/selfUpdate';

const damagedModel = () => ({ pre: range(0, 6), post: range(7, 9), damaged: true });
const entryOf = (l: Line) => ({ timestamp: l.ts, message: l.msg, stream: l.err ? 'stderr' : 'stdout' });
const entriesOf = (from: number, to: number) => range(from, to).map(entryOf);
const tails = () => h.reads.map((a) => a[a.indexOf('--tail') + 1]);

class FakeRes extends EventEmitter {
  writable = true;
  out = '';
  ended = false;
  write(chunk: string) { this.out += chunk; return true; }
  end() { this.ended = true; this.writable = false; this.emit('close'); }
  frames() {
    return this.out.split('\n\n').filter(Boolean).map((b) => ({ event: /^event: (.*)$/m.exec(b)![1], data: JSON.parse(/^data: (.*)$/m.exec(b)![1]) }));
  }
}

async function stream(name: string, lines: number, restart?: () => Promise<boolean>) {
  const req = new EventEmitter();
  const res = new FakeRes();
  pipeContainerLogs(req, res, name, lines, true, restart);
  await pollUntil(() => res.ended);
  return res.frames();
}

function writeBot(containerIds: string[], status = 'running') {
  fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({
    instances: {
      b1: {
        id: 'b1', sanitizedName: 'bot1', displayName: 'Bot 1', titleName: 'Bot 1', status,
        sourceType: 'docker-image', envVars: {}, containerIds,
        createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T00:00:00.000Z',
      },
    },
  }));
}

const composeFile = path.join(h.dir, 'bots', 'b1', 'docker-compose.yml');

beforeEach(() => {
  h.logs = {};
  h.reads = [];
  h.buffers = [];
  h.spawned = [];
  fs.rmSync(composeFile, { force: true });
});
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('NM60 a log read stops at a damaged entry and shows the entries docker can read after it', () => {
  it('getContainerLogs on a damaged log returns the entries after the damage and marks it', async () => {
    h.logs.c1 = damagedModel();
    expect(await dockerClient.getContainerLogs('c1', 100)).toEqual({ entries: entriesOf(7, 9), damaged: { readable: 3, since: ts(7) } });
  });

  it('a log whose last line docker cannot read returns no entries and readable 0', async () => {
    h.logs.c1 = { pre: range(0, 6), post: [], damaged: true };
    expect(await dockerClient.getContainerLogs('c1', 100)).toEqual({ entries: [], damaged: { readable: 0, since: null } });
  });

  it('getBotLogs keeps the clean container whole, shows the damaged one after the damage, and notes only that one', async () => {
    writeBot(['c-dmg', 'c-ok']);
    h.logs['c-dmg'] = damagedModel();
    h.logs['c-ok'] = { pre: [{ ts: '2026-12-01T09:00:00Z', msg: 'ok one' }, { ts: '2026-12-01T09:00:01Z', msg: 'ok two' }], post: [], damaged: false };
    const res = await containerManager.getBotLogs('b1');
    expect(res.success).toBe(true);
    const text = res.logs!.join('\n');
    expect(text).toContain('[c-ok] ok one');
    expect(text).toContain('[c-ok] ok two');
    for (const i of [7, 8, 9]) expect(text).toContain(`[c-dmg] line e${i}`);
    for (const i of [0, 6]) expect(text).not.toContain(`line e${i}`);
    expect(res.notes).toEqual([`c-dmg: ${dockerClient.damagedLogNotice({ readable: 3, since: ts(7) })}`]);
  });

  it('the stream sends the damaged frame first and tails only the readable entries', async () => {
    h.logs.c1 = damagedModel();
    const frames = await stream('c1', 50);
    expect(h.spawned).toEqual([['logs', '-f', '--timestamps', '--tail', '3', 'c1']]);
    expect(frames.filter((f) => f.event === 'log').map((f) => f.data.log)).toEqual(['line e7', 'line e8', 'line e9']);
    expect(frames[0]).toMatchObject({ event: 'damaged', data: { readable: 3, since: ts(7) } });
    expect(frames[0].data.notice).toBe(dockerClient.damagedLogNotice({ readable: 3, since: ts(7) }));
  });

  it('entries written between the reads only add clean entries at the end', async () => {
    const log = { ...damagedModel(), afterRead: (k: number) => { if (k === 1 && log.post.length === 3) log.post.push(e(10), e(11)); } };
    h.logs.c1 = log;
    const read = await dockerClient.getContainerLogs('c1', 100);
    if (!('entries' in read)) throw new Error('read failed');
    expect(read.entries.length).toBeGreaterThan(0);
    for (const entry of read.entries) expect(dockerClient.compareDockerTimes(entry.timestamp!, ts(7))).toBeGreaterThanOrEqual(0);
  });

  it('docker timestamps order by seconds and nanoseconds, not as text', () => {
    expect(dockerClient.compareDockerTimes('2026-01-02T03:04:05.5Z', '2026-01-02T03:04:05.123456789Z')).toBeGreaterThan(0);
    expect(dockerClient.compareDockerTimes('2026-01-02T03:04:05.5Z', '2026-01-02T03:04:06Z')).toBeLessThan(0);
    expect(dockerClient.compareDockerTimes('2026-01-02T03:04:05.5Z', '2026-01-02T03:04:05.500000000Z')).toBe(0);
  });

  it('the TUI prints the damaged frame as a line', () => {
    const notice = "This container's log file has a damaged entry.";
    expect(containerFrameLine({ event: 'damaged', data: { readable: 3, since: ts(7), notice } } as never)).toEqual({ line: notice });
  });

  it('the web Logs popup prints the damaged frame', () => {
    const page = fs.readFileSync(path.join(__dirname, '../../src/webui/public/index.html'), 'utf8');
    expect(page).toContain("es.addEventListener('damaged'");
    expect(page).toMatch(/addEventListener\('damaged'[\s\S]{0,400}log-line system">\$\{escapeHtml\(d\.notice\)\}/);
  });

  it('the self-update failure shows the helper log lines after the damage', async () => {
    h.logs['dbm-self-update'] = damagedModel();
    fs.writeFileSync(path.join(h.dir, 'manager-update.json'), JSON.stringify({ opId: 'op1', state: 'pending', bootId: 'earlier', target: 'b'.repeat(40) }));
    const last = await selfUpdate.readLastUpdate();
    expect(last?.state).toBe('failed');
    expect(last?.message).toContain('line e7\nline e8\nline e9\n');
    expect(last?.message).not.toContain('line e6');
  });

  it('a clean log costs one extra one-line read and returns what --tail N returns', async () => {
    h.logs.c1 = { pre: range(0, 9), post: [], damaged: false };
    expect(await dockerClient.getContainerLogs('c1', 100)).toEqual({ entries: entriesOf(0, 9) });
    expect(h.reads).toEqual([['logs', '--tail', '1', '--timestamps', 'c1'], ['logs', '--tail', '100', '--timestamps', 'c1']]);
  });
});

describe('NM60 second round: the probes see what the stream sees', () => {
  it('a clean log whose last entry went to stderr reads clean and returns its stdout entries, as before', async () => {
    h.logs.c1 = { pre: [...range(0, 8), { ...e(9), err: true }], post: [], damaged: false };
    expect(await dockerClient.getContainerLogs('c1', 100)).toEqual({ entries: entriesOf(0, 8) });
  });

  it('the stream of a clean log with stderr entries sends exactly what the plain stream sends', async () => {
    const lines = [...range(0, 6), { ...e(7), err: true }, e(8), { ...e(9), err: true }];
    h.logs.c1 = { pre: lines, post: [], damaged: false };
    const frames = await stream('c1', 50);
    expect(h.spawned).toEqual([['logs', '-f', '--timestamps', '--tail', '50', 'c1']]);
    expect(frames.map((f) => f.event)).toEqual([...lines.map(() => 'log'), 'end']);
    const logs = frames.filter((f) => f.event === 'log').map((f) => f.data);
    expect([...logs].sort((a, b) => a.log.localeCompare(b.log))).toEqual(lines.map((l) => ({ log: l.msg, timestamp: l.ts })));
    expect(frames[frames.length - 1].data).toEqual({ code: 0 });
  });

  it('a damaged log whose entries after the damage all went to stderr shows those entries', async () => {
    h.logs.c1 = { pre: range(0, 6), post: range(7, 9).map((l) => ({ ...l, err: true })), damaged: true };
    expect(await dockerClient.getContainerLogs('c1', 100)).toEqual({
      entries: range(7, 9).map((l) => entryOf({ ...l, err: true })), damaged: { readable: 3, since: ts(7) },
    });
  });

  it('a container that just started reads clean, with both reads redone in order', async () => {
    const log = {
      pre: [] as Line[], post: [] as Line[], damaged: false,
      afterRead: (_k: number, nth: number) => {
        if (nth === 1) log.pre.push(...range(0, 2));
        if (nth === 2) log.pre.push(...range(3, 4));
      },
    };
    h.logs.c1 = log;
    expect(await dockerClient.getContainerLogs('c1', 100)).toEqual({ entries: entriesOf(0, 4) });
    expect(tails()).toEqual(['1', '100', '1', '100']);
  });

  it('lines written between the reads under a clock stepped back read clean', async () => {
    const back: Line = { ts: '2026-12-01T10:00:04Z', msg: 'line back' };
    const log = { pre: range(0, 9), post: [] as Line[], damaged: false, afterRead: (_k: number, nth: number) => { if (nth === 1) log.pre.push(back); } };
    h.logs.c1 = log;
    expect(await dockerClient.getContainerLogs('c1', 100)).toEqual({ entries: [...entriesOf(0, 9), entryOf(back)] });
    expect(tails()).toEqual(['1', '100']);
  });

  it('a read whose newest time equals the newest entry\'s time reads clean, as docker stamps partial entries alike', async () => {
    const same = (i: number): Line => ({ ts: ts(9), msg: `line e${i}` });
    h.logs.c1 = { pre: [...range(0, 5), same(6)], post: [same(7), same(8), same(9)], damaged: true };
    expect(await dockerClient.getContainerLogs('c1', 100)).toEqual({ entries: [...entriesOf(0, 5), entryOf(same(6))] });
  });

  it('each probe can hold its whole tail at docker\'s largest entry size', async () => {
    h.logs.c1 = damagedModel();
    await dockerClient.getContainerLogs('c1', 200);
    expect(h.buffers.length).toBe(h.reads.length);
    h.reads.forEach((args, i) => expect(h.buffers[i]).toBeGreaterThanOrEqual(Number(args[args.indexOf('--tail') + 1]) * (16 * 1024 + 64)));
  });

  it('a note counts only the damaged container\'s lines that the tail shows', async () => {
    writeBot(['c-dmg', 'c-a', 'c-b']);
    const at = (h0: number, i: number, msg: string): Line => ({ ts: `2026-12-01T${String(h0).padStart(2, '0')}:00:${String(i).padStart(2, '0')}Z`, msg });
    const post = Array.from({ length: 33 }, (_, i) => at(8, i, `dmg ${i}`));
    h.logs['c-dmg'] = { pre: Array.from({ length: 5 }, (_, i) => at(7, i, `old ${i}`)), post, damaged: true };
    h.logs['c-a'] = { pre: Array.from({ length: 34 }, (_, i) => at(9, i, `a ${i}`)), post: [], damaged: false };
    h.logs['c-b'] = { pre: Array.from({ length: 34 }, (_, i) => at(10, i, `b ${i}`)), post: [], damaged: false };
    const res = await containerManager.getBotLogs('b1', 100);
    expect(res.logs).toHaveLength(100);
    expect(res.logs!.filter((l) => l.includes('[c-dmg]'))).toHaveLength(32);
    expect(res.notes).toHaveLength(1);
    expect(res.notes![0]).toContain('so only entries written after it can be read. At least 33 entries were written after it, and the last 32 (from 2026-12-01T08:00:01Z) are shown.');
  });

  it('the notice names Restart only for a bot whose Restart recreates its containers', async () => {
    writeBot(['c-dmg']);
    h.logs['c-dmg'] = damagedModel();
    const without = await containerManager.getBotLogs('b1');
    expect(without.notes![0]).not.toContain('Restart');
    expect(without.notes![0]).toMatch(/A new container starts a new log file\.$/);
    fs.mkdirSync(path.dirname(composeFile), { recursive: true });
    fs.writeFileSync(composeFile, 'services: {}\n');
    const withCompose = await containerManager.getBotLogs('b1');
    expect(withCompose.notes![0]).toMatch(/Restart the bot from the manager to start a new log file\.$/);
  });

  it('the stream\'s notice names Restart only when told the Restart recreates the containers', async () => {
    h.logs.c1 = damagedModel();
    expect((await stream('c1', 50)).find((f) => f.event === 'damaged')!.data.notice).not.toContain('Restart');
    h.logs.c1 = damagedModel();
    expect((await stream('c1', 50, async () => true)).find((f) => f.event === 'damaged')!.data.notice).toContain('Restart the bot from the manager');
  });
});

describe('NM60 third round: fail open', () => {
  const split = (): Line[] => [{ ts: ts(7), msg: 'c1', partial: true }, { ts: ts(8), msg: 'c2', partial: true }, { ts: ts(9), msg: 'c3' }];
  const joined = `c1${ts(7)} c2${ts(7)} c3`;

  it('a clean log whose last line docker split into partial entries reads clean and shows today\'s entries', async () => {
    h.logs.c1 = { pre: [...range(0, 6), ...split()], post: [], damaged: false };
    expect(await dockerClient.getContainerLogs('c1', 100)).toEqual({ entries: [...entriesOf(0, 6), { timestamp: ts(7), message: joined, stream: 'stdout' }] });
    h.logs.c1 = { pre: [...range(0, 6), ...split()], post: [], damaged: false };
    const frames = await stream('c1', 50);
    expect(h.spawned).toEqual([['logs', '-f', '--timestamps', '--tail', '50', 'c1']]);
    expect(frames.some((f) => f.event === 'damaged')).toBe(false);
  });

  it('an unstamped line from the docker CLI never becomes the mark', async () => {
    h.logs.c1 = { ...damagedModel(), cliErr: 'WARNING: the docker CLI said something' };
    const read = await dockerClient.getContainerLogs('c1', 100);
    if (!('entries' in read)) throw new Error('read failed');
    expect(read.damaged).toEqual({ readable: 3, since: ts(7) });
    expect(read.entries.filter((x) => x.timestamp)).toEqual(entriesOf(7, 9));
    h.logs.c2 = { pre: [], post: [], damaged: false, cliErr: 'WARNING: only this' };
    expect(await dockerClient.getContainerLogs('c2', 100)).toEqual({ entries: [] });
  });

  it('the notice names Restart only when the bot is recorded running, since Restart then runs compose down', async () => {
    writeBot(['c-dmg'], 'stopped');
    h.logs['c-dmg'] = damagedModel();
    fs.mkdirSync(path.dirname(composeFile), { recursive: true });
    fs.writeFileSync(composeFile, 'services: {}\n');
    const res = await containerManager.getBotLogs('b1');
    expect(res.notes![0]).not.toContain('Restart');
    expect(res.notes![0]).toMatch(/A new container starts a new log file\.$/);
  });

  it('the self-update failure shows a split helper line without the stamps docker put inside it', async () => {
    h.logs['dbm-self-update'] = { pre: [...range(0, 6), ...split()], post: [], damaged: false };
    fs.writeFileSync(path.join(h.dir, 'manager-update.json'), JSON.stringify({ opId: 'op1', state: 'pending', bootId: 'earlier', target: 'b'.repeat(40) }));
    const last = await selfUpdate.readLastUpdate();
    expect(last?.message).toContain('line e6\nc1c2c3');
    expect(last?.message).not.toContain('2026-12-01T');
  });
});

describe('NM60 fourth round: docker stamps partial entries alike, and the counts stay true', () => {
  const update = () => fs.writeFileSync(path.join(h.dir, 'manager-update.json'), JSON.stringify({ opId: 'op1', state: 'pending', bootId: 'earlier', target: 'b'.repeat(40) }));

  it('a clean log read while a long line is written reads clean when its later chunks push the first out of the tail', async () => {
    const log = {
      pre: [...range(0, 6), { ts: ts(7), msg: 'c1', partial: true }] as Line[], post: [] as Line[], damaged: false,
      afterRead: (_k: number, nth: number) => {
        if (nth === 1) log.pre.push({ ts: ts(8), msg: 'c2', partial: true }, { ts: ts(9), msg: 'c3', partial: true }, { ts: ts(10), msg: 'c4' });
      },
    };
    h.logs.c1 = log;
    expect(await dockerClient.getContainerLogs('c1', 3)).toEqual({ entries: [{ timestamp: ts(7), message: `c2${ts(7)} c3${ts(7)} c4`, stream: 'stdout' }] });
    expect(tails()).toEqual(['1', '3']);
  });

  it('a stderr read opened by an unstamped CLI line is judged by its newest stamp anywhere', async () => {
    const log = {
      pre: range(0, 9), post: [] as Line[], damaged: false, cliErr: 'WARNING: the docker CLI said something', cliFirst: true,
      afterRead: (_k: number, nth: number) => {
        if (nth === 1) log.pre.push({ ts: '2026-12-01T10:00:06Z', msg: 'line x' }, { ts: '2026-12-01T10:00:04Z', msg: 'line back', err: true });
      },
    };
    h.logs.c1 = log;
    expect(await dockerClient.getContainerLogs('c1', 2)).toEqual({ entries: [{ timestamp: '2026-12-01T10:00:06Z', message: 'line x', stream: 'stdout' }] });
  });

  it('an empty first read and a later read with only CLI lines read clean', async () => {
    const log = { pre: [] as Line[], post: [] as Line[], damaged: false, cliErr: undefined as string | undefined, afterRead: (k: number) => { log.cliErr = k === 1 ? undefined : 'WARNING: only this'; } };
    h.logs.c1 = log;
    expect(await dockerClient.getContainerLogs('c1', 100)).toEqual({ entries: [] });
  });

  it('a clean helper log reads the whole log as before, so an empty last entry shows no stamp', async () => {
    h.logs['dbm-self-update'] = { pre: [...range(0, 6), { ts: ts(9), msg: '' }], post: [], damaged: false };
    update();
    const last = await selfUpdate.readLastUpdate();
    expect(last?.message).toContain('line e6');
    expect(last?.message).not.toContain('2026-12-01T');
    expect(h.reads[h.reads.length - 1]).toEqual(['logs', 'dbm-self-update']);
  });

  it('a damaged helper log strips a bare stamp left by an empty stdout entry', async () => {
    h.logs['dbm-self-update'] = { pre: range(0, 6), post: [e(7), { ts: ts(8), msg: '' }, { ...e(9), err: true }], damaged: true };
    update();
    const last = await selfUpdate.readLastUpdate();
    expect(last?.message).toContain('line e7');
    expect(last?.message).toContain('line e9');
    expect(last?.message).not.toContain('2026-12-01T');
  });

  it('the notice says at least, since entries can land during the search and before the spawn', () => {
    expect(dockerClient.damagedLogNotice({ readable: 3, since: ts(7) })).toBe("This container's log file has a damaged entry, which a power loss or crash can leave. Docker can't read across it, so only entries written after it are shown. At least 3 entries were written after it; the first one read is from 2026-12-01T10:00:05.91Z. A new container starts a new log file.");
    expect(dockerClient.damagedLogNotice({ readable: 1, since: null })).toContain('At least 1 entry was written after it. ');
  });

  it('a note does not count the CLI\'s unstamped lines as the container\'s lines', async () => {
    writeBot(['c-dmg', 'c-a', 'c-b']);
    const at = (h0: number, i: number, msg: string): Line => ({ ts: `2026-12-01T${String(h0).padStart(2, '0')}:00:${String(i).padStart(2, '0')}Z`, msg });
    h.logs['c-dmg'] = { pre: Array.from({ length: 5 }, (_, i) => at(7, i, `old ${i}`)), post: Array.from({ length: 32 }, (_, i) => at(8, i, `dmg ${i}`)), damaged: true, cliErr: 'WARNING: the docker CLI said something' };
    h.logs['c-a'] = { pre: Array.from({ length: 34 }, (_, i) => at(9, i, `a ${i}`)), post: [], damaged: false };
    h.logs['c-b'] = { pre: Array.from({ length: 34 }, (_, i) => at(10, i, `b ${i}`)), post: [], damaged: false };
    const res = await containerManager.getBotLogs('b1', 100);
    expect(res.logs).toHaveLength(100);
    expect(res.notes![0]).toContain('At least 32 entries were written after it, and the last 31 (from 2026-12-01T08:00:01Z) are shown.');
  });
});
