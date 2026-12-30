// The bot NM86's build tests start from, over nm72-fake.ts with its image store on: buildImage, rmi and the label
// listing run real. The test file mocks child_process and the modules around the lanes, and gives the source's folder.
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { expect, vi } from 'vitest';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { composeCalls, fake, resetFake } from './nm72-fake';
import { DB, D_REF } from './nm72-bot';
import { COMPANION_URL, FLEET_DB, SMDB } from './migrate-fake';

export interface Host { dir: string; repo: string; head: string | null; mode: 'docker' | 'casaos'; fetchError: string | null }

export const STAMP = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/;
export const tagOf = (image: string): string => image.slice(image.lastIndexOf(':') + 1);

/**
 * Refuses writes of compose files until it is lifted. `noSpace` picks the files whose new text finds no room on the
 * disk; `stuck` is the file whose new text is on the disk and cannot be renamed into place, and `atStuck` runs then.
 */
export function refuseComposeWrites({ noSpace = () => false, stuck, atStuck = () => {} }: { noSpace?: (file: string) => boolean; stuck?: string; atStuck?: () => void }): () => void {
  const { stageFileKeepingOwner: stage, writeFileKeepingOwner: write } = storeFile;
  const check = (file: string) => { if (file.endsWith('docker-compose.yml') && noSpace(file)) throw new Error('ENOSPC'); };
  const spies = [
    vi.spyOn(storeFile, 'writeFileKeepingOwner').mockImplementation((file, data, mode) => { check(file); write(file, data, mode); }),
    vi.spyOn(storeFile, 'stageFileKeepingOwner').mockImplementation((file, data, mode) => {
      check(file);
      const staged = stage(file, data, mode);
      return file === stuck ? { drop: staged.drop, put: () => { staged.drop(); atStuck(); throw new Error('EPERM'); } } : staged;
    }),
  ];
  return () => spies.forEach(s => s.mockRestore());
}

export function buildBench(h: Host) {
  const registryPath = () => path.join(h.dir, 'instances.json');
  const stored = (): any => JSON.parse(fs.readFileSync(registryPath(), 'utf-8')).instances.b1;
  const botCompose = () => path.join(h.dir, 'bots', 'b1', 'docker-compose.yml');
  const deployedCompose = () => (h.mode === 'casaos' ? path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1', 'docker-compose.yml') : botCompose());
  const text = (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : null);
  const services = (): Record<string, any> => YAML.parse(fs.readFileSync(deployedCompose(), 'utf-8')).services;
  const mountsFile = () => path.join(h.dir, 'bots', 'b1', 'env', 'builtMounts.json');
  /** The host file a config file that no bind of the compose covers is delivered to. */
  const configHostFile = (inContainer: string) => path.join(h.mode === 'casaos' ? path.join(h.dir, 'DATA', 'AppData', 'b1') : path.join(h.dir, 'bots', 'b1'), '.smdb-config', ...inContainer.split('/').slice(1));
  const repoFile = (name: string, body: string | null) => {
    if (body === null) fs.rmSync(path.join(h.repo, name), { force: true });
    else fs.writeFileSync(path.join(h.repo, name), body);
  };

  /** The bot says that it is online, which ends the wait after its start; no report of it stays on record. */
  async function online(): Promise<void> {
    const waits = () => !!containerManager.withoutRecordSecrets(containerManager.getBot('b1'))?.onlineWait;
    if (!waits()) return;
    // Repeated, since a report of the millisecond in which the wait began does not count.
    for (const until = performance.now() + 10_000; waits() && performance.now() < until;) {
      recordReport('b1', 'online');
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(waits()).toBe(false);
    forgetReport('b1');
  }

  function reset(): void {
    // A wait that the case before left must not end in this one.
    containerManager.endOnlineWait('b1', 'next case');
    resetFake();
    fake.imageStore = true;
    Object.assign(h, { mode: 'docker', head: 'a'.repeat(40), fetchError: null });
    for (const d of ['bots', 'DATA', 'repo']) fs.rmSync(path.join(h.dir, d), { recursive: true, force: true });
    fs.rmSync(registryPath(), { force: true });
    fs.mkdirSync(path.join(h.repo, '.git'), { recursive: true });
    repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n');
    repoFile('Dockerfile', 'FROM node:24\n');
    fake.images['postgres:16-alpine'] = { id: 'sha256:pg', digests: [D_REF] };
    fake.images['redis:7'] = { id: 'sha256:redis', digests: [] };
    // The status page a CasaOS compose of a bot without a web port gets.
    fake.images['nginx:alpine'] = { id: 'sha256:nginx', digests: [] };
    containerManager.START_DB_READY.deadlineMs = 200;
    containerManager.START_DB_READY.pauseMs = 1;
  }

  function writeBot(database = true, over: Record<string, unknown> = {}): void {
    fs.mkdirSync(path.join(h.dir, 'bots', 'b1', 'env'), { recursive: true });
    fs.writeFileSync(registryPath(), JSON.stringify({ instances: { b1: {
      id: 'b1', sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB,
      envVars: database ? {} : { DATA_BACKEND: 'file' }, lastBuiltCommit: null, updateToken: 'tok-b1-0123456789', createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
      ...(database ? { fleetDb: { ...FLEET_DB, password: 'pw' } } : {}), ...over,
    } } }));
    envManager.setEnvVars('b1', database ? { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: COMPANION_URL } : { DATA_BACKEND: 'file' });
  }

  /** b1 built from the first commit, started and online, with no report on record; then the source moved to the second. */
  async function runningBot(database = true): Promise<void> {
    if (!fs.existsSync(registryPath())) writeBot(database);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    await online();
    if (database) expect(fake.containers[DB]).toMatchObject({ state: 'running' });
    h.head = 'b'.repeat(40);
  }

  /** Everything a failed build must leave as it was. */
  const state = () => ({
    bot: text(botCompose()), deployed: text(deployedCompose()), mounts: text(mountsFile()),
    commit: stored().lastBuiltCommit, status: stored().status, containers: structuredClone(fake.containers),
  });

  /** The compose calls since `from` that create, stop or remove a container. */
  const touched = (from: number) => ['up', 'rm', 'stop', 'down'].flatMap(sub => composeCalls(from, sub));

  const builtImages = () => Object.keys(fake.images).filter(n => n.startsWith('b1-b1'));

  return { stored, services, botCompose, deployedCompose, mountsFile, configHostFile, repoFile, reset, writeBot, runningBot, online, state, touched, builtImages };
}
