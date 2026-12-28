import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// NM200: when a process cannot be started because memory is short, Node throws at the call. src/docker/processStart.ts
// answers that throw, so every other file starts its processes through it.

const SRC = path.join(__dirname, '../../src');
const GUARD = 'docker/processStart.ts';
const HOW = 'start the process with startProcess or execFileGuarded of src/docker/processStart.ts; a promisified or synchronous form is listed here only once its throw is caught';

/** What the files outside the guard take from child_process: the promisified forms, and the synchronous calls with their number. */
const LISTED = [
  'casaos/detector.ts: exec promisified',
  'docker/containerManager.ts: exec promisified',
  'docker/dockerClient.ts: execFile promisified',
  'docker/dockerClient.ts: execFileSync called',
  'docker/dockerClient.ts: execSync called',
  'docker/dockerClient.ts: execSync called',
  'index.ts: execSync called',
  'index.ts: execSync called',
  'index.ts: execSync called',
  'manager/selfUpdate.ts: execFile promisified',
  'templates/pcsProcessing.ts: exec promisified',
];

function files(dir: string, under = ''): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const name = under ? `${under}/${entry.name}` : entry.name;
    return entry.isDirectory() ? files(path.join(dir, entry.name), name) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [name] : [];
  });
}

const isModule = (node: ts.Node | undefined): boolean => !!node && ts.isStringLiteralLike(node) && /^(node:)?child_process$/.test(node.text);

/** Every use of a child_process function in a source text; the module taken whole counts as one use, whatever is done with it. */
function uses(name: string, text: string): string[] {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const local = new Map<string, string>();
  const found: string[] = [];
  for (const s of sf.statements) {
    if (ts.isExportDeclaration(s) && isModule(s.moduleSpecifier) && !s.isTypeOnly) found.push('the module exported');
    if (ts.isImportEqualsDeclaration(s) && ts.isExternalModuleReference(s.moduleReference) && isModule(s.moduleReference.expression)) found.push('the module whole');
    if (!ts.isImportDeclaration(s) || !isModule(s.moduleSpecifier) || !s.importClause || s.importClause.isTypeOnly) continue;
    const named = s.importClause.namedBindings;
    if (s.importClause.name || (named && ts.isNamespaceImport(named))) found.push('the module whole');
    if (named && ts.isNamedImports(named)) for (const e of named.elements) if (!e.isTypeOnly) local.set(e.name.text, (e.propertyName ?? e.name).text);
  }
  const walk = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isCallExpression(node) && isModule(node.arguments[0])) found.push('the module whole');
    if (ts.isIdentifier(node) && local.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
      const call = ts.isCallExpression(node.parent) ? node.parent : null;
      const how = call?.expression === node ? 'called' : call && call.expression.getText(sf) === 'promisify' ? 'promisified' : 'handed on';
      found.push(`${local.get(node.text)} ${how}`);
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return found.map(use => `${name}: ${use}`);
}

describe('NM200: who starts a process', () => {
  it('only processStart.ts calls execFile or spawn of child_process, and the other forms are the listed ones', () => {
    const all = files(SRC);
    expect(all).toContain(GUARD);
    expect(uses(GUARD, fs.readFileSync(path.join(SRC, GUARD), 'utf8')).sort()).toEqual([`${GUARD}: execFile handed on`, `${GUARD}: spawn called`, `${GUARD}: spawn called`]);
    const found = all.filter(name => name !== GUARD).flatMap(name => uses(name, fs.readFileSync(path.join(SRC, name), 'utf8')));
    expect(found.sort(), HOW).toEqual(LISTED);

    expect(uses('a.ts', "import { spawn as go, execFile, type ChildProcess } from 'node:child_process';\nconst s = go; execFile('x'); /re/.exec('x');"))
      .toEqual(['a.ts: spawn handed on', 'a.ts: execFile called']);
    for (const whole of ["import * as cp from 'child_process';", "import cp from 'child_process';", "const { spawn } = require('child_process');", "void import('child_process');"]) {
      expect(uses('a.ts', whole)).toEqual(['a.ts: the module whole']);
    }
    expect(uses('a.ts', "import type { ChildProcess } from 'child_process';\n// spawn('x')\nlet c: ChildProcess;")).toEqual([]);
  });
});
