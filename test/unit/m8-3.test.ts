import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// M8 lane 3: the manager's web page is gone from the source, the build and the dependencies. Row 15 of the sheet's
// section 5.

const root = path.resolve(__dirname, '../..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));

describe('m8 lane 3: the page', () => {
  it('row 15: the build script does not copy src/webui/public, and the folder does not exist', () => {
    expect(pkg.scripts.build).toBe('tsc');
    expect(fs.existsSync(path.join(root, 'src/webui/public'))).toBe(false);
  });

  it('row 15: cors and @types/cors are gone from package.json and the lockfile', () => {
    expect(pkg.dependencies.cors).toBeUndefined();
    expect(pkg.devDependencies['@types/cors']).toBeUndefined();
    expect(lock.packages[''].dependencies.cors).toBeUndefined();
    expect(lock.packages[''].devDependencies['@types/cors']).toBeUndefined();
    expect(lock.packages['node_modules/cors']).toBeUndefined();
    expect(lock.packages['node_modules/@types/cors']).toBeUndefined();
    expect(lock.packages['node_modules/object-assign']).toBeUndefined();
    expect(lock.packages['node_modules/vary']).toBeDefined();
  });
});
