import { describe, expect, it } from 'vitest';
import { CLOCK_SLACK_MS, dumpFileName, strayTrimVictims } from '../../src/instance/backupFiles';

const H = 3_600_000;
const D = 24 * H;
const NOW = new Date(2026, 11, 10, 10, 30, 0, 0).getTime();
const mainH = (ago: number) => dumpFileName('main', 'hourly', NOW - ago);
const mainD = (ago: number) => dumpFileName('main', 'daily', NOW - ago);
const copyH = (ago: number) => dumpFileName('copy', 'hourly', NOW - ago);
const copyD = (ago: number) => dumpFileName('copy', 'daily', NOW - ago);

describe('NM58: the trim of a family this machine does not back up', () => {
  it('1 every old dump of the other family goes, its newest included; the held family and other files stay', () => {
    const held = [mainH(H), mainD(5 * H), mainH(3 * D)];
    const old = [3, 4, 5, 6, 7].map(d => copyH(d * D));
    const files = [...held, ...old, 'copy-uploaded.dump', 'pre-restore-x.dump', 'notes.txt'];
    expect(strayTrimVictims(files, 'copy', NOW, null, null, [])).toEqual({ victims: [...old].sort(), clockAhead: false });
  });

  it('2 the other family\'s newest is the folder\'s newest: it stays, its older dumps past keep go', () => {
    const files = [copyH(3 * D), copyH(4 * D), copyH(5 * D), copyH(H)];
    expect(strayTrimVictims(files, 'copy', NOW, null, null, []).victims).toEqual([copyH(3 * D), copyH(4 * D), copyH(5 * D)].sort());
    expect(strayTrimVictims([copyH(3 * D), copyH(4 * D)], 'copy', NOW, null, null, []).victims).toEqual([copyH(4 * D)]);
  });

  it('3 the other family\'s last good stays while the held family has none, and goes once it has one', () => {
    const good = copyH(5 * D);
    const files = [mainH(H), copyH(3 * D), copyH(4 * D), good];
    expect(strayTrimVictims(files, 'copy', NOW, good, null, []).victims).toEqual([copyH(3 * D), copyH(4 * D)].sort());
    expect(strayTrimVictims(files, 'copy', NOW, good, mainH(H), []).victims).toEqual([copyH(3 * D), copyH(4 * D), good].sort());
  });

  it('3 a held family\'s last good that is no longer in the folder does not count: the other family\'s last good stays', () => {
    const good = copyH(5 * D);
    const files = [mainH(H), copyH(3 * D), copyH(4 * D), good];
    expect(strayTrimVictims(files, 'copy', NOW, good, mainH(10 * D), []).victims).toEqual([copyH(3 * D), copyH(4 * D)].sort());
  });

  it('4 the dump a failed restore names and the dump a running test reads stay', () => {
    const restore = copyH(4 * D);
    const testing = copyH(6 * D);
    const files = [mainH(H), copyH(3 * D), restore, copyH(5 * D), testing];
    expect(strayTrimVictims(files, 'copy', NOW, null, null, [restore, null, testing, undefined]).victims).toEqual([copyH(3 * D), copyH(5 * D)].sort());
  });

  it('5 a stamp ahead of the clock in either family deletes nothing', () => {
    const old = [copyH(3 * D), copyH(4 * D)];
    expect(strayTrimVictims([dumpFileName('main', 'hourly', NOW + 2 * H), ...old], 'copy', NOW, null, null, [])).toEqual({ victims: [], clockAhead: true });
    expect(strayTrimVictims([mainH(H), dumpFileName('copy', 'daily', NOW + 2 * H), ...old], 'copy', NOW, null, null, [])).toEqual({ victims: [], clockAhead: true });
    expect(strayTrimVictims([dumpFileName('copy', 'hourly', NOW + 2 * H), mainH(3 * D), mainH(4 * D), copyH(H)], 'main', NOW, null, null, [])).toEqual({ victims: [], clockAhead: true });
  });

  it('5 a stamp exactly the clock slack ahead is not ahead of the clock: the trim goes on', () => {
    const files = [dumpFileName('main', 'hourly', NOW + CLOCK_SLACK_MS), copyH(3 * D)];
    expect(strayTrimVictims(files, 'copy', NOW, null, null, [])).toEqual({ victims: [copyH(3 * D)], clockAhead: false });
  });

  it('6 daily dumps of the other family younger than 30 days stay; older ones and old hourlies go', () => {
    const files = [mainH(H), copyD(3 * D), copyD(29 * D), copyD(31 * D), copyH(3 * D)];
    expect(strayTrimVictims(files, 'copy', NOW, null, null, []).victims).toEqual([copyD(31 * D), copyH(3 * D)].sort());
  });

  it('the main family on a machine that holds the copy trims the same way', () => {
    const old = [mainH(3 * D), mainD(31 * D)];
    expect(strayTrimVictims([copyH(H), mainD(10 * D), ...old], 'main', NOW, null, null, []).victims).toEqual([...old].sort());
  });
});
