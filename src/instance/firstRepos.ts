/**
 * Gives a running bot the module repositories its install form asked for. The entries wait on the bot's record; each
 * pass reads the bot's own list first, so an entry the bot already has is never added again.
 */
import * as containerManager from '../docker/containerManager';
import * as dockerClient from '../docker/dockerClient';
import { findAppCapabilities } from '../config/appCapabilities';
import { repoKey } from '../config/moduleRepos';
import { readBody, readEnvelope, runConsoleVerb } from './botConsole';
import { InstanceConfig } from '../types';

/** The bot tests the address and clones it within addMs (the limit of Bot settings' own add). */
export const FIRST_REPOS_TIMING = { firstTickMs: 30_000, tickMs: 30_000, readMs: 30_000, addMs: 150_000 };

const OUTDATED = "this bot's version has no module repositories yet; update the bot";
const TOKEN_LOST = "its token can't be decrypted (the manager's encryption key changed). Drop it and add the repository again under Bot settings, Module repositories";

const nameOf = (instance: InstanceConfig): string => instance.displayName || instance.id;

function log(instance: InstanceConfig, repo: string, what: string): void {
  console.log(`[Repos] ${nameOf(instance)}: the module repository ${repo} from the install ${what}`);
}

async function sendOne(instance: InstanceConfig, clock: () => number): Promise<void> {
  const waiting = instance.firstRepos ?? [];
  if (waiting.length === 0) return;
  const command = findAppCapabilities(instance.sourceUrl)?.console?.command;
  if (!command || command.length === 0) return;
  const container = await containerManager.runningAppContainer(instance);
  if (!container) return;
  const startedAt = await dockerClient.containerStartedAt(container);
  if (startedAt === null) return;
  const start = `${container}@${startedAt}`;
  const due = waiting.filter(r => r.refused !== start);
  if (due.length === 0) return;

  const read = readBody(await runConsoleVerb({ container, command, verb: ['appstore', 'repos', '--json'], timeoutMs: FIRST_REPOS_TIMING.readMs }), FIRST_REPOS_TIMING.readMs);
  const listed = read.kind === 'done' ? read.body.repositories : null;
  if (!Array.isArray(listed)) {
    const error = read.kind === 'outdated' ? OUTDATED
      : `the bot's list of module repositories could not be read: ${read.kind === 'done' ? 'the answer held no list' : read.error}`;
    for (const r of due) containerManager.patchFirstRepo(instance.id, r.id, { error, refused: read.kind === 'outdated' ? start : null });
    return;
  }
  const has = new Set(listed.map(r => repoKey({ url: String(r?.url ?? ''), branch: String(r?.branch ?? '') })));

  for (const { id } of due) {
    // Read again: an entry can be dropped while another one is sent.
    const r = containerManager.getBot(instance.id)?.firstRepos?.find(x => x.id === id);
    if (!r) continue;
    if (has.has(repoKey(r))) {
      containerManager.dropFirstRepo(instance.id, id);
      log(instance, r.name, 'is in the bot');
      continue;
    }
    // An add that got no answer can still be running in the bot until its limit, unless the bot restarted.
    if (r.sent && r.sent.start === start && clock() - r.sent.at < FIRST_REPOS_TIMING.addMs) continue;
    if (r.token === '') {
      containerManager.patchFirstRepo(instance.id, id, { error: TOKEN_LOST, refused: start });
      continue;
    }
    containerManager.patchFirstRepo(instance.id, id, { sent: { at: clock(), start }, refused: null });
    const input = JSON.stringify({ name: r.name, url: r.url, branch: r.branch, ...(r.token ? { githubToken: r.token } : {}) });
    const exit = await runConsoleVerb({ container, command, verb: ['appstore', 'repo-add', '--stdin'], input, timeoutMs: FIRST_REPOS_TIMING.addMs });
    const outcome = readEnvelope(exit, FIRST_REPOS_TIMING.addMs);
    if (outcome.kind === 'done') {
      containerManager.dropFirstRepo(instance.id, id);
      log(instance, r.name, 'was added to the bot');
    } else if (outcome.kind === 'unconfirmed') {
      containerManager.patchFirstRepo(instance.id, id, { error: `can't confirm whether the bot added it: ${outcome.error}` });
      if (r.error === undefined) log(instance, r.name, "was sent: can't confirm whether the bot added it");
    } else {
      containerManager.patchFirstRepo(instance.id, id, { sent: null, refused: start, error: outcome.kind === 'outdated' ? OUTDATED : outcome.error });
      log(instance, r.name, 'was refused by the bot; the reason is on the bot screen');
    }
  }
}

let ticking = false;

/** One pass over every instance, in sequence; a pass that is still running is not started twice. */
export async function runFirstReposTick(clock: () => number = Date.now): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    for (const instance of containerManager.getAllBots()) {
      try {
        await sendOne(instance, clock);
      } catch (err) {
        const why = containerManager.scrubbedRecordText(instance.id, err instanceof Error ? err.message : String(err));
        console.error(`[Repos] ${nameOf(instance)}: the pass over the module repositories from the install failed: ${why}`);
      }
    }
  } finally {
    ticking = false;
  }
}

let firstTimer: ReturnType<typeof setTimeout> | null = null;
let interval: ReturnType<typeof setInterval> | null = null;

export function startFirstRepos(): void {
  if (firstTimer || interval) return;
  firstTimer = setTimeout(() => {
    firstTimer = null;
    void runFirstReposTick();
    interval = setInterval(() => { void runFirstReposTick(); }, FIRST_REPOS_TIMING.tickMs);
  }, FIRST_REPOS_TIMING.firstTickMs);
}

export function stopFirstRepos(): void {
  if (firstTimer) clearTimeout(firstTimer);
  if (interval) clearInterval(interval);
  firstTimer = null;
  interval = null;
}
