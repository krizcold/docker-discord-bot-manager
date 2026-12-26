import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

// NM186: the manager's tables carry no version. CREATE TABLE IF NOT EXISTS leaves a table that exists as it is, so a column
// added to its statement would be missing in every database made before.

const SRC = path.join(__dirname, '../../src');
const PINNED: Record<string, string[]> = JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/manager-tables.json'), 'utf8'));
const HOW = 'the databases that exist keep the table as it was made, so put the old statement back and add a column behind it with ALTER TABLE ... ADD COLUMN IF NOT EXISTS; test/fixtures/manager-tables.json only gets new tables';

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? sources(file) : entry.name.endsWith('.ts') ? [fs.readFileSync(file, 'utf8')] : [];
  });
}

/** Every table of smdb_manager that a source text makes, with the lines of its columns. */
function tablesIn(texts: string[]): Array<[string, string[]]> {
  return texts.flatMap(text => [...text.matchAll(/CREATE TABLE IF NOT EXISTS smdb_manager\.(\w+) \(([\s\S]*?)\);/g)]
    .map(([, name, body]): [string, string[]] => [name, body.trim().split('\n').map(line => line.trim())]));
}

describe("NM186: the statements that make the manager's own tables", () => {
  const texts = sources(SRC);
  const tables = tablesIn(texts);

  it('each table is made by one statement, and by no other form of it', () => {
    expect(tables.map(([name]) => name).sort()).toEqual(Object.keys(PINNED));
    const any = texts.flatMap(text => [...text.matchAll(/CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF NOT EXISTS\s+)?smdb_manager\./gi)]);
    expect(any).toHaveLength(tables.length);
  });

  it.each(Object.keys(PINNED))('%s is made as on the databases that exist', name => {
    expect(tables.find(([made]) => made === name)?.[1], `smdb_manager.${name}: ${HOW}`).toEqual(PINNED[name]);
  });

  it('a column added to a statement is seen', () => {
    const changed = texts.map(text => text.replace('smdb_manager.copies (', 'smdb_manager.copies (\n  extra text,'));
    expect(tablesIn(changed).find(([name]) => name === 'copies')?.[1]).not.toEqual(PINNED.copies);
  });
});
