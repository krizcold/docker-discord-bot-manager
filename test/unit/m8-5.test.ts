import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { Bot } from '../../src/cli/tui/api';
import { keptStartQuestion } from '../../src/cli/tui/dbtext';

// M8 lane 5: route, log and error texts name the terminal's screens and actions, not the removed page's; and the
// Start on a new database question of each variant is pinned to its text.

const root = path.resolve(__dirname, '../..');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : /\.(ts|tsx)$/.test(e.name) ? [p] : [];
  });
}

const PAGE_WORDS = /(Database|State) window|press the same button|this button|Upload a backup|is downloading|the UI will|uploaded (backup|dump)|Reload to see|Database modal|on the card|upload one|(Files|Database|Manager|Sources|Switch) panel/i;

describe('m8 lane 5: texts', () => {
  it('no code line in src names the page\'s windows, buttons, upload or download', () => {
    const hits: string[] = [];
    for (const file of sourceFiles(path.join(root, 'src'))) {
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        if (PAGE_WORDS.test(line)) hits.push(`${path.relative(root, file)}:${i + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it('no comment in src/cli cites a line of index.html', () => {
    const hits: string[] = [];
    for (const file of sourceFiles(path.join(root, 'src/cli'))) {
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (/index\.html/.test(line)) hits.push(`${path.relative(root, file)}:${i + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it('no code line in src sends the operator to the page\'s Database modal, a bot card or an upload', () => {
    const hits: string[] = [];
    for (const file of sourceFiles(path.join(root, 'src'))) {
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        if (/Database modal|on (the|its) card|bot's card|bot card|upload one/i.test(line)) hits.push(`${path.relative(root, file)}:${i + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it('the inherited restore notice after a take-over sends the operator to the backups folder', () => {
    const text = fs.readFileSync(path.join(root, 'src/instance/fleetSwitch.ts'), 'utf8');
    expect(text).toContain("Restore a dump before choosing Running (if this machine has none, copy one from the old main into this bot's backups folder: the Database screen says where)");
  });

  it('the move-out route text says where the dump is and how it moves, with no upload', () => {
    const text = fs.readFileSync(path.join(root, 'src/instance/fleetMove.ts'), 'utf8');
    expect(text).toContain("let text = `The backup ${file} is ready in this bot's backups folder. Copy only the dump to the other machine's backups folder for that bot, rename it there from pre-move-<time>.dump to moved-<time>.dump, and restore it with the bot in Maintenance or Off. This bot stays stopped here, with its database login blocked, until you Cancel the move.`;");
  });
});

const bot = (over: Partial<Bot>) => ({ id: 'b1', ...over }) as Bot;
const TAIL = ' The bot gets a new data folder that holds maintenance.json so its next start is a maintenance boot. The bot stays stopped, and its State becomes Running.';
const LAST = 'Put back returns the kept database and folder; Delete removes them after a dump.';

describe('m8 lane 5: keptStartQuestion', () => {
  it('main', () => {
    expect(keptStartQuestion(bot({ keptStartVariant: 'main' }))).toEqual([
      'Start on a new database?',
      "The bot's database is stopped, and its volume and the bot's data folder are kept as they are, the folder under the name data.kept-<the start's time>. A new empty database starts on a new volume with the same login, so the Database URL does not change." + TAIL,
      LAST,
    ]);
  });

  it('copy', () => {
    expect(keptStartQuestion(bot({ keptStartVariant: 'copy' }))).toEqual([
      'Start on a new database?',
      "This machine's live copy is stopped, and its volume and the bot's data folder are kept as they are; this machine holds no live copy afterwards." + TAIL,
      LAST,
    ]);
  });

  it('folder', () => {
    expect(keptStartQuestion(bot({ keptStartVariant: 'folder' }))).toEqual([
      'Start on a new database?',
      "The bot's data folder is kept as it is, under a new name, and its database is not changed." + TAIL,
      LAST,
    ]);
  });

  it('unknown: no variant', () => {
    expect(keptStartQuestion(bot({}))).toEqual([
      'Start on a new database?',
      "The manager can't confirm what this start keeps: when the bot list was last read, the bot's settings could not be read or named no database to start again. The start reads them again and refuses if that is still so." + TAIL,
      LAST,
    ]);
  });

  it('the join clause: a bot with a join names the certificate files', () => {
    expect(keptStartQuestion(bot({ keptStartVariant: 'folder', fleetJoin: {} } as Partial<Bot>))[1]).toBe(
      "The bot's data folder is kept as it is, under a new name, and its database is not changed. The bot gets a new data folder that holds maintenance.json, and the join's certificate files, so its next start is a maintenance boot. The bot stays stopped, and its State becomes Running.",
    );
  });
});
