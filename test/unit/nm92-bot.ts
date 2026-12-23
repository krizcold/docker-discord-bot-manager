// The bot NM92's tests start from: nm86-bot.ts's bot, with a real git clone of a real git origin as its source, so the
// commit the clone stands at is what git says. The test file mocks child_process; git runs through the real one.
import { createRequire } from 'module';
import * as fs from 'fs';
import * as path from 'path';
import { expect, vi } from 'vitest';
import * as containerManager from '../../src/docker/containerManager';
import * as instanceUpdater from '../../src/instance/instanceUpdater';
import { recordReport, ReportState } from '../../src/instance/botReport';
import { fake } from './nm72-fake';
import { buildBench, Host } from './nm86-bot';

const { execFileSync } = createRequire(import.meta.url)('child_process') as typeof import('child_process');
export const git = (repo: string, ...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export type Says = [ReportState, string?] | null;

export function goingBackBench(h: Host) {
  const bench = buildBench(h);
  const { stored } = bench;
  const origin = path.join(h.dir, 'origin');
  const template = path.join(h.dir, 'template');
  /** The source's commits, oldest first; `from` is the one the bot runs, `to` the one the Update builds. */
  const commits = { older: '', from: '', to: '', next: '' };

  /** Once per file: the origin with its four commits, and a clone of it that stands at `from`. */
  function makeOrigin(): void {
    fs.mkdirSync(origin, { recursive: true });
    git(origin, 'init', '-q', '-b', 'main');
    for (const name of ['older', 'from', 'to', 'next'] as const) {
      fs.writeFileSync(path.join(origin, 'docker-compose.yml'), `services:\n  app:\n    build: .\n    command: run-${name}\n`);
      fs.writeFileSync(path.join(origin, 'Dockerfile'), 'FROM node:20\n');
      fs.writeFileSync(path.join(origin, 'version.txt'), name);
      git(origin, 'add', '.');
      git(origin, 'commit', '-q', '-m', name);
      commits[name] = git(origin, 'rev-parse', 'HEAD');
    }
    moveOrigin(commits.from);
    git(h.dir, 'clone', '-q', '-c', 'core.autocrlf=false', '--branch', 'main', '--single-branch', origin, template);
  }
  const moveOrigin = (commit: string) => fs.writeFileSync(path.join(origin, '.git', 'refs', 'heads', 'main'), `${commit}\n`);

  function reset(): void {
    bench.reset();
    fs.rmSync(path.join(h.dir, 'sources'), { recursive: true, force: true });
    fs.cpSync(template, h.repo, { recursive: true });
    moveOrigin(commits.from);
    fs.writeFileSync(path.join(h.dir, 'sources.json'), JSON.stringify({ sources: { src1: { id: 'src1', url: origin, branch: 'main', lastCommitHash: commits.from, autoUpdate: false, createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z' } } }));
  }

  /** b1 built from `from`, started and online; the source's newest commit is `to`. */
  async function onlineBot(database = false): Promise<void> {
    await bench.runningBot(database);
    expect(runs()).toBe(commits.from);
    moveOrigin(commits.to);
    recordReport('b1', 'online');
  }

  const cloneHead = () => git(h.repo, 'rev-parse', 'HEAD');
  const cloneBranch = () => git(h.repo, 'rev-parse', '--abbrev-ref', 'HEAD');
  const app = () => fake.containers['b1-app-1'];
  /** The commit label of the image the app container was made from. */
  const runs = () => fake.images[app()?.image]?.labels?.['dbm.commit'];
  const upsOfApp = (from: number) => fake.calls.slice(from).filter(c => /^compose .* up /.test(c) && c.split(' ').includes('app'));
  /** The commit label of each image built since `from`, in order. */
  const builtCommits = (from: number) => fake.calls.slice(from).filter(c => c.startsWith('build ')).map(c => /dbm\.commit=(\w*)/.exec(c)?.[1]);
  const patchRecord = (patch: Record<string, unknown>, id = 'b1') => {
    const file = path.join(h.dir, 'instances.json');
    const reg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    reg.instances[id] = { ...reg.instances[id], ...patch };
    fs.writeFileSync(file, JSON.stringify(reg));
  };

  /** Whether the clone reaches its repository; the clone keeps what it fetched before. */
  const reachOrigin = (reached: boolean) => { git(h.repo, 'remote', 'set-url', 'origin', reached ? origin : path.join(h.dir, 'unreachable')); };

  let talking: NodeJS.Timeout | undefined;
  /**
   * From now on the bot repeats, as a real one does, what the version in its running container has to say. With both
   * versions given, the old one speaks only after the new one ran, so its report never decides what the Update expects.
   */
  function botSays(by: { from?: Says; to?: Says }): void {
    quiet();
    let swapped = by.to === undefined;
    talking = setInterval(() => {
      if (app()?.state !== 'running') return;
      swapped ||= runs() === commits.to;
      const says = runs() === commits.from ? by.from : runs() === commits.to ? by.to : null;
      if (says && swapped) recordReport('b1', says[0], says[1]);
    }, 5);
  }
  function quiet(): void { clearInterval(talking); }

  /** Resolves once the running Update waits for the new version's report. */
  const checking = () => vi.waitFor(() => {
    expect(containerManager.getBotLogCollector('b1').getLogs().some(e => e.message.includes('until the bot reports'))).toBe(true);
  }, { timeout: 15_000, interval: 5 });

  return { ...bench, commits, origin, makeOrigin, moveOrigin, reset, onlineBot, cloneHead, cloneBranch, app, runs, upsOfApp, builtCommits, patchRecord, reachOrigin, botSays, quiet, checking, stored };
}

/** One tick of the scheduled updates: the ids it updates, once the bot `last`, which is due, had its turn. */
export async function schedulerTick(last: string): Promise<string[]> {
  const ids: string[] = [];
  const update = vi.spyOn(containerManager, 'pullAndRebuild').mockImplementation(async (id) => { ids.push(id); return { success: true }; });
  let run: () => void = () => {};
  const timer = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => { run = fn; return 0; }) as unknown as typeof setInterval);
  instanceUpdater.startInstanceUpdater();
  timer.mockRestore();
  try {
    run();
    await vi.waitFor(() => expect(ids).toContain(last), { timeout: 15_000, interval: 5 });
  } finally {
    instanceUpdater.stopInstanceUpdater();
    update.mockRestore();
  }
  return ids;
}
