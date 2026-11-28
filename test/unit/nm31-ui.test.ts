import { afterAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm31-ui-'));
  process.env.DATA_DIR = dir;
  return { dir };
});

import * as fs from 'fs';
import { KEPT_TEXT, deleteDone, newStartDone, putBackDone } from '../../src/instance/keptData';
import { backupStatusLines, keptOpenLineText, keptStepWords, timeIn } from '../../src/cli/tui/dbtext';
import type { BackupFamilyStatus, KeptOpView } from '../../src/cli/tui/api';
import type { KeptOpRecord, KeptStep } from '../../src/types';
import { family } from './m4-fake';

afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

const SET_ID = '2026-11-17T12-00-00-000Z';
const DATA_DIR = '/data/bots/bota/data';
const OUT = `${DATA_DIR}.kept-${SET_ID}`;
const IN = `${DATA_DIR}.new-${SET_ID}`;
const rec = (over: Partial<KeptOpRecord>): KeptOpRecord => ({
  op: 'new-start', set: SET_ID, stamp: SET_ID, startedAt: '2026-11-17T12:00:00.000Z', parts: ['db', 'folder'], dataDir: DATA_DIR, outDir: OUT, inDir: IN,
  offMessage: '', sharers: [], step: 'recorded', ...over,
});
/** The record as the terminal gets it: through JSON, so an absent field stays absent. */
const view = (r: KeptOpRecord): KeptOpView => JSON.parse(JSON.stringify(r));
const openLine = (r: KeptOpRecord): string => keptOpenLineText(view(r));

describe('nm31 ui: the terminal\'s open record line', () => {
  it('open record (1 of 3): a new-start record reads T-N-OPEN with its steps; a reverse reads Put back\'s line', () => {
    const steps: KeptStep[] = ['recorded', 'db-stopped', 'db-out', 'swapped', 'folder', 'db-in', 'db-up', 'login'];
    for (const parts of [['db', 'folder'], ['copy', 'folder'], ['folder']] as Array<KeptOpRecord['parts']>) {
      for (const step of steps) {
        const r = rec({ parts, step, lastError: 'the database did not stop (timeout)' });
        expect(openLine(r), `${parts} ${step}`).toBe(KEPT_TEXT.nOpen('the database did not stop (timeout)', newStartDone(r)));
      }
    }
    expect(openLine(rec({ step: 'swapped' }))).toBe(KEPT_TEXT.nOpen('x', newStartDone(rec({ step: 'swapped' })))
      .replace('Start on a new database stopped before it finished: x.', 'Start on a new database has not finished: it runs now, or the manager restarted while it ran.'));
    // B4 and C2 (code review 1): a reverse offers no Put back to press
    expect(openLine(rec({ step: 'swapped', undo: true, lastError: 'x' }))).toBe(`Put back stopped before it finished: x. Done so far: ${putBackDone(rec({ step: 'swapped' })).join(', ')}. Run it again to finish going back to the earlier data; until it finishes, the bot stays stopped and Start is refused.`);
  });

  it('open record (2 of 3): a put-back record reads T-P-OPEN with its steps', () => {
    for (const step of ['recorded', 'db-stopped', 'db-out', 'swapped', 'folder', 'db-in', 'settled'] as KeptStep[]) {
      for (const parts of [['db', 'folder'], ['copy'], ['folder']] as Array<KeptOpRecord['parts']>) {
        const r = rec({ op: 'put-back', asideSet: '2026-11-17T13-00-00-000Z', parts, step, lastError: 'the data folder could not be renamed (EBUSY)' });
        expect(openLine(r), `${parts} ${step}`).toBe(KEPT_TEXT.pOpen('the data folder could not be renamed (EBUSY)', putBackDone(r)));
      }
    }
  });

  it('open record (3 of 3): a delete record reads a whole sentence alone, else T-X-OPEN', () => {
    const whole = [KEPT_TEXT.xDisk(100, 2124), KEPT_TEXT.xDump('pg_dump exited 1') + KEPT_TEXT.xNoWork('bota-fleet-postgres-data'), KEPT_TEXT.xCheck('pre-delete-x.dump', 'counts differ'),
      KEPT_TEXT.xArchive('ENOSPC'), KEPT_TEXT.xArchCheck('x.tar', 'a.txt differs', '/k'), KEPT_TEXT.xPartial({ volume: 'v', err: 'in use', dump: 'd.dump' }),
      KEPT_TEXT.xCurrent('v'), KEPT_TEXT.xInUse('v', 'c1'), KEPT_TEXT.xPath('/x'), KEPT_TEXT.aDocker('v')];
    for (const text of whole) expect(openLine(rec({ op: 'delete', parts: ['db', 'folder'], step: 'copy-made', lastError: text }))).toBe(text);
    for (const step of ['recorded', 'copy-made', 'dumped', 'scratch-gone', 'checked', 'archived', 'archive-checked', 'removing'] as KeptStep[]) {
      const r = rec({ op: 'delete', parts: ['db', 'folder'], step, lastError: 'the scratch copy smdb-keptcopy-a could not be removed (busy)' });
      expect(openLine(r), step).toBe(KEPT_TEXT.xOpen('the scratch copy smdb-keptcopy-a could not be removed (busy)', deleteDone(r), step !== 'removing'));
    }
  });

  it('A10 terminal line (code review 3): an open new-start stopped on T-N-GONE ends with the server\'s gone tail, per variant', () => {
    for (const [parts, variant] of [[['db', 'folder'], 'main'], [['copy', 'folder'], 'copy'], [['folder'], 'folder']] as const) {
      const r = rec({ parts: [...parts], step: 'swapped', lastError: KEPT_TEXT.nGone(DATA_DIR), folderGone: true } as Partial<KeptOpRecord>);
      expect(openLine(r)).toBe(KEPT_TEXT.nOpen(r.lastError!, newStartDone(r), variant));
    }
    const other = rec({ parts: ['db', 'folder'], step: 'swapped', lastError: 'x' });
    expect(openLine(other)).toBe(KEPT_TEXT.nOpen('x', newStartDone(other)));
  });
});

const KEPT_WAIT = "Backups wait until this bot's Start on a new database or Put back finishes.";

describe('nm31 ui: backups while a record is open (skip kept)', () => {
  it('the terminal: backupStatusLines and the empty list say the same', async () => {
    const { emptyBackupsText } = await import('../../src/cli/tui/dbtext');
    const f = family({ skip: 'kept', lastFile: null, lastAt: null, test: null }) as BackupFamilyStatus;
    expect(backupStatusLines(f, timeIn('UTC')).map(l => l.text)).toEqual([KEPT_WAIT]);
    expect(emptyBackupsText({ enabled: true, scoped: true, main: f })).toBe(`No backups. ${KEPT_WAIT}`);
  });
});

describe('nm31 ui: code review 1, fix 2', () => {
  it('C3 (code review 1): a copy start that stopped the live copy says the live copy was stopped, in keptData and in the terminal', () => {
    const r = rec({ parts: ['copy', 'folder'], step: 'db-out', lastError: 'x' });
    expect(newStartDone(r)).toEqual(['the live copy was stopped', 'its service was taken out of the compose']);
    expect(keptStepWords(view(r))).toEqual(['the live copy was stopped', 'its service was taken out of the compose']);
    expect(newStartDone(rec({ parts: ['db', 'folder'], step: 'db-stopped' }))).toEqual(['the database was stopped']);
    expect(keptStepWords(view(rec({ parts: ['db', 'folder'], step: 'db-stopped' })))).toEqual(['the database was stopped']);
  });
});

describe('nm31 ui: code review 3', () => {
  it('C12 (code review 3): the line of an open reverse whose folder step found the data folder missing says so', () => {
    const r = rec({ parts: ['folder'], step: 'folder', undo: true, folderMissing: true, lastError: 'x' } as Partial<KeptOpRecord>);
    expect(keptStepWords(view(r))).toEqual(['the kept data was recorded as in use and the data in use as kept', 'the data folder was found missing and left so']);
    expect(keptStepWords(view(r))).toEqual(putBackDone(r));
    expect(openLine(r)).not.toContain('exchanged');
  });
});
