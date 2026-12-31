import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// What the manager's start makes of the marks that a stop of the manager left on the disk. Each case writes the
// registry, the notes and the log files as such a stop leaves them.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nmm-cut-marks-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const logRoot = path.join(h.dir, 'work-logs');
const [EARLIER, WAIT, BACKUP, STOP, CHAIN] = [1, 2, 3, 4, 5].map(n => `00000000-0000-4000-8000-00000000000${n}`);
const at = (minute: number) => `2026-12-30T10:0${minute}:00.000Z`;

const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
const restarted = (base: string) => `${base} Can't confirm that it is online: the manager restarted while it waited for that.`;
const cutOff = (kind: string) => `The ${kind} of B1 was cut off: can't confirm how it ended.`;
const BACKUP_MADE = 'The backup of B1 is made: hourly-1.dump';

const stored = (): any => JSON.parse(fs.readFileSync(registryFile, 'utf-8')).instances.b1;
const work = (id: string, kind: string, text: string, over: Record<string, unknown> = {}) =>
  ({ id, kind, by: 'person', outcome: 'good', text, startedAt: at(1), endedAt: at(2), seen: false, steps: [], log: true, ...over });
const STEPS = [{ id: 'start', label: 'Starting', state: 'done', startedAt: 1, endedAt: 2 }, { id: 'online', label: 'Waiting until it is online', state: 'working', startedAt: 2 }];
const waiting = (kind: string, base: string) => work(WAIT, kind, `${base} ${WAITS}`, { outcome: 'unsure', waits: true, steps: STEPS });
const mark = (kind: string) => ({ id: WAIT, kind, by: 'person', startedAt: at(1) });
const madeBackup = () => work(BACKUP, 'backup', BACKUP_MADE, { startedAt: at(3), endedAt: at(4) });

function writeBot(over: Record<string, unknown>): void {
  fs.writeFileSync(registryFile, JSON.stringify({ instances: { b1: {
    id: 'b1', sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'running', sourceType: 'git', sourceId: 'src1', sourceUrl: 'https://example.invalid/bot',
    envVars: {}, lastBuiltCommit: null, updateToken: 'tok-b1-0123456789', createdAt: at(0), updatedAt: at(0), ...over,
  } } }));
}
const writeNote = (note: Record<string, unknown>) => fs.writeFileSync(noteFile, JSON.stringify({ b1: note }));
function writeLog(id: string, text: string): void {
  fs.mkdirSync(path.join(logRoot, 'b1'), { recursive: true });
  fs.writeFileSync(path.join(logRoot, 'b1', `${id}.json`), text);
}
const writeWork = (ended: { id: string }) => writeLog(ended.id, JSON.stringify({ work: ended, lines: [] }));

/** The manager's start. Answers the outcomes that its log alone tells. */
function boot(): string[] {
  vi.mocked(console.warn).mockClear();
  containerManager.loadOpRecords();
  containerManager.settleCutWork();
  const opening = '[Init] b1: one outcome is kept for each bot, so this one is told here alone: ';
  return vi.mocked(console.warn).mock.calls.map(c => String(c[0])).filter(l => l.startsWith(opening)).map(l => l.slice(opening.length));
}

beforeEach(() => {
  for (const left of [registryFile, noteFile, logRoot]) fs.rmSync(left, { recursive: true, force: true });
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('a cut wait for "online" whose log file is gone', () => {
  it('keeps the sentence and the steps of the stored outcome', () => {
    writeBot({ lastWork: waiting('start', 'B1 left maintenance.'), onlineWait: mark('start') });
    expect(boot()).toEqual([]);
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ id: WAIT, kind: 'start', outcome: 'unsure', text: restarted('B1 left maintenance.') });
    expect(lastWork.steps.map((s: any) => `${s.id}:${s.state}`)).toEqual(['start:done', 'online:not-reached']);
  });

  it.each([
    ['restart', 'B1 was restarted.'],
    ['move', 'The move of B1 ended.'],
  ])('after a backup had ended, of a %s: the sentence of its kind', (kind, base) => {
    writeBot({ lastWork: madeBackup(), onlineWait: mark(kind), ranBeside: [WAIT] });
    expect(boot()).toEqual([BACKUP_MADE]);
    expect(stored().lastWork).toMatchObject({ id: WAIT, kind, outcome: 'unsure', text: restarted(base) });
  });
});

describe('the outcomes that the log alone tells', () => {
  it('none for a cut wait with nothing beside it', () => {
    const waits = waiting('start', 'B1 was started.');
    writeBot({ lastWork: waits, onlineWait: mark('start') });
    writeWork(waits);
    expect(boot()).toEqual([]);
    expect(stored().lastWork).toMatchObject({ id: WAIT, text: restarted('B1 was started.') });
  });

  it('a cut wait whose note was not removed is one work, so its outcome is not told beside itself', () => {
    const waits = waiting('start', 'B1 was started.');
    writeBot({ lastWork: madeBackup(), onlineWait: mark('start'), ranBeside: [WAIT] });
    writeWork(waits);
    writeNote({ op: 'start', startedAt: at(1), work: WAIT, by: 'person', after: EARLIER });
    expect(boot()).toEqual([BACKUP_MADE]);
    expect(stored().lastWork).toMatchObject({ id: WAIT, text: restarted('B1 was started.') });
  });

  it('a cut stop that came after the wait and a backup: the wait, and not the backup that the stop replaces', () => {
    const waits = waiting('start', 'B1 was started.');
    writeBot({ lastWork: madeBackup(), onlineWait: mark('start'), ranBeside: [WAIT] });
    writeWork(waits);
    writeNote({ op: 'stop', startedAt: at(5), work: STOP, by: 'person', after: BACKUP, before: WAIT });
    expect(boot()).toEqual([restarted('B1 was started.')]);
    expect(stored().lastWork).toMatchObject({ id: STOP, kind: 'stop', text: cutOff('stop') });
  });
});

it('a chain that began while the marks of a cut wait and a cut backup stood, and whose file is damaged: its outcome stands, since it came last', () => {
  const chain = { id: CHAIN, kind: 'move', step: 'copy', startedAt: at(5), before: { state: 'running', ran: true }, resumed: true };
  writeBot({ lastWork: work(EARLIER, 'build', 'B1 was built.'), onlineWait: mark('start'), backupRunning: { id: BACKUP, startedAt: at(3), after: EARLIER }, chain });
  writeLog(CHAIN, '{');
  writeNote({ op: 'move', startedAt: at(5), work: CHAIN, by: 'person', after: EARLIER, before: BACKUP });
  expect(boot().sort()).toEqual([restarted('B1 was started.'), cutOff('backup')].sort());
  expect(stored().lastWork).toMatchObject({ id: CHAIN, kind: 'move', outcome: 'unsure', text: "Can't confirm how the move of B1 ended: the file with its result could not be read." });
});

it('the outcome of a backup marked seen, before a start of the manager could settle the wait beside it: the next start still tells the wait', () => {
  const waits = waiting('start', 'B1 was started.');
  writeBot({ lastWork: madeBackup(), onlineWait: mark('start'), ranBeside: [WAIT] });
  writeWork(waits);
  const whole = fs.readFileSync(registryFile, 'utf-8');
  fs.writeFileSync(registryFile, '{');
  boot();
  fs.writeFileSync(registryFile, whole);
  expect(containerManager.markWorkSeen('b1', BACKUP)).toBe(true);
  expect(stored()).toMatchObject({ lastWork: { id: BACKUP, seen: true }, onlineWait: mark('start') });
  expect(boot()).toEqual([BACKUP_MADE]);
  expect(stored().lastWork).toMatchObject({ id: WAIT, text: restarted('B1 was started.'), seen: false });
});
