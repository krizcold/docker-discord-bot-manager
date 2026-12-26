// NM165: instances.json that stops reading in the middle of an operation, and what the texts say of it.
import * as fs from 'fs';
import * as path from 'path';
import { vi } from 'vitest';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';

const file = () => path.join(process.env.DATA_DIR as string, 'instances.json');
const NOT_JSON = '{ not json';

/** Makes instances.json unreadable and answers what puts its content back; a second break keeps the first content. */
let good: string | null = null;
export function breakRegistry(): void {
  const now = fs.readFileSync(file(), 'utf-8');
  if (now === NOT_JSON) return;
  good = now;
  fs.writeFileSync(file(), NOT_JSON);
}

export function mendRegistry(): void {
  if (good !== null) fs.writeFileSync(file(), good);
  good = null;
}

/** The registry's own sentence while it does not read, and the same as a reason inside another sentence. */
export function fault(): string {
  const text = containerManager.registryFault();
  if (!text) throw new Error('instances.json reads');
  return text;
}
export const reason = () => fault().replace(/\.$/, '');

/** Every lookup of a bot goes on for real; instances.json stops reading just before the first one `when` takes. */
export function breakAtLookup(when: () => boolean): void {
  const real = containerManager.getBot;
  let done = false;
  vi.spyOn(containerManager, 'getBot').mockImplementation(id => {
    if (!done && when()) { done = true; breakRegistry(); }
    return real(id);
  });
}

/** Counts the reads of instances.json from here on; `fails` takes the ones that find the file unreadable. */
export function countReads(fails: (n: number) => boolean = () => false): { n: number } {
  const real = storeFile.storeFileState;
  const count = { n: 0 };
  vi.spyOn(storeFile, 'storeFileState').mockImplementation(f => {
    if (path.basename(f) !== 'instances.json' || !fails(++count.n)) return real(f);
    return { kind: 'broken', error: 'instances.json did not read' };
  });
  return count;
}

/** `fn` run for real, and instances.json broken right after it: for a mock of the call the file stops reading at. */
export const thenBreak = <A extends unknown[], R>(fn: (...args: A) => R, when: (...args: A) => boolean = () => true) => (...args: A): R => {
  const r = fn(...args);
  if (when(...args)) breakRegistry();
  return r;
};
