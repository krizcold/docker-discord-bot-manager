/**
 * How an Update goes and ended: the texts every surface shows, what the bot's record keeps of it, the answer to the
 * bot's update-status hook, and the message to the owner.
 */

import * as containerManager from '../docker/containerManager';
import { InstanceConfig, InstanceLane, UpdateOutcome } from '../types';
import { utcText } from './backupFiles';

/**
 * What docker said of the bot's app container at the end of an Update, read once: it is down, docker gave no answer, or
 * docker listed it. `before`: the listed container holds the version from before; `other`: it is not known to.
 * `restarts` is null when docker did not say whether it was restarting the container, nor how often it had.
 */
export type AppAnswer = { app: 'down' } | { app: 'unknown' } | { app: 'before' | 'other'; restarts: { restarting: boolean; count: number } | null };

export function isRestarting(answer: AppAnswer): boolean {
  return 'restarts' in answer && answer.restarts?.restarting === true;
}

/**
 * Whether the bot is confirmed to run: docker listed its container and said that it was not restarting it. The bot's own
 * report that it is `online` stands in for a missing answer about restarts.
 */
export function confirmedToRun(answer: AppAnswer, online = false): boolean {
  return 'restarts' in answer && (answer.restarts ? !answer.restarts.restarting : online);
}

/** Whether the container an Update made ended at least once since its start; the count of the one from before is older than the Update. */
export function newOneEnded(answer: AppAnswer): boolean {
  return answer.app === 'other' && !!answer.restarts?.count;
}

/** The version the deployed compose names: its commit, none when nothing is deployed, or why it cannot be told. */
export type InPlace = { commit: string } | { none: true } | { unknown: string };

const short = (commit: string): string => commit.slice(0, 7);
const newVersion = (to?: string): string => (to ? `The new version ${short(to)}` : 'The new version');
const plain = (error: string): string => error.trim().replace(/^Error: /, '');
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);
/** An error or a report's detail as it stands inside a sentence. */
const reason = (text: string): string => plain(text).replace(/\s*\n\s*/g, ' ').replace(/\.$/, '');
const detailText = (detail?: string): string => (detail ? ` ${sentence(detail.charAt(0).toUpperCase() + detail.slice(1))}` : '');

/** The lane of an Update that goes back. */
export type BackLane = InstanceLane & { from: string; reason: string };
/** What every ending of going back begins with. */
const wentWrong = (lane: BackLane): string => `${newVersion(lane.to)} did not come online (${reason(lane.reason)}). The version from before, ${short(lane.from)},`;

/** The start of the version in place that a failed Update made because the bot was down: `error` when it failed. */
export interface StartedAgain { place?: InPlace; error?: string }

/**
 * Whether the bot runs, from docker's one answer. One look cannot tell a crash loop from a container that stays up after
 * a restart, so only one that docker never restarted "runs"; of the others the text says what docker showed.
 */
export function runText(answer: AppAnswer, wasRunning: boolean, again?: StartedAgain): string {
  if (answer.app === 'unknown') return "Can't confirm whether the bot runs: docker did not answer.";
  if (answer.app === 'down') {
    if (!wasRunning) return 'The bot is stopped, as it was before.';
    return again?.error ? `The bot does not run: its start failed (${reason(again.error)}).` : 'The bot does not run.';
  }
  const { app, restarts } = answer;
  const plainRun = restarts !== null && !restarts.restarting && restarts.count === 0;
  if (again) {
    const { place } = again;
    const started = `The bot had stopped, so it was started again${place ? ` with ${'commit' in place ? `${short(place.commit)}, ` : ''}the version in place` : ''}.`;
    return plainRun ? started : `${started} ${runText({ app: 'other', restarts }, wasRunning)}`;
  }
  const held = app === 'before' ? "The bot's container still had the version from before" : '';
  if (plainRun) return held ? 'The bot still runs the version from before.' : "The bot's container runs.";
  if (!restarts) {
    return held ? `${held}; docker listed it when the update ended, but did not say whether it was restarting it.`
      : "Docker listed the bot's container when the update ended, but did not say whether it was restarting it.";
  }
  if (restarts.restarting) return `${held ? `${held}; it` : "The bot's container"} had stopped, and docker was restarting it when the update ended.`;
  return `${held ? `${held} and` : "The bot's container"} ran when the update ended; docker had restarted it ${restarts.count === 1 ? 'once' : `${restarts.count} times`} since its start.`;
}

function inPlaceText(place: InPlace): string {
  if ('commit' in place) return `The version in place is ${short(place.commit)}.`;
  return 'none' in place ? 'No version is in place.' : `Can't confirm which version is in place: ${reason(place.unknown)}.`;
}

export const UPDATE_TEXT = {
  notStartedFetch: (error: string): string => `The update did not start: ${reason(error)}. Nothing was changed.`,
  notStarted: (error: string): string => `The update did not start: ${sentence(plain(error))}`,
  /** `composeChanged`: the deployed compose already names the new version and could not be put back. `pulled`: the image of a bot from an image was pulled before the failure. `buildRan`: docker built, or files of the bot may have been written already. */
  buildFailed: (to: string | undefined, error: string, runs: string, { composeChanged, pulled, buildRan }: { composeChanged?: true; pulled?: true; buildRan?: true } = {}): string => {
    const kept = composeChanged ? '' : pulled || buildRan ? '; the deployed compose file was not changed' : ', so nothing was changed';
    return `The update${to ? ` to ${short(to)}` : ''} failed ${composeChanged || pulled || buildRan ? 'while it was built' : 'before its build began'}${pulled ? ', after the image was pulled' : ''}${kept}. ${runs} ${plain(error)}`;
  },
  cutFailed: (to: string | undefined, error: string, place: InPlace, answer: AppAnswer, wasRunning: boolean, again?: StartedAgain): string => {
    const runs = `${runText(answer, wasRunning, again && { error: again.error })}${answer.app === 'before' && !again ? ' Restart applies the version in place.' : ''}`;
    return `The update${to ? ` to ${short(to)}` : ''} was cut by a restart of the manager and failed when it was run again. ${inPlaceText(place)} ${runs} ${sentence(plain(error))}`;
  },
  built: (to: string | undefined, runs: string, off: boolean): string =>
    `Built ${to ? short(to) : 'the new version'}. ${runs} ${off ? 'The bot is Off; choose Running on its State screen to start the new version.' : 'The new version starts with the next Start.'}`,
  builtNotStarted: (to: string | undefined, error: string, runs: string): string =>
    `Built ${to ? short(to) : 'the new version'}, but it was not started: ${reason(error)}. ${runs} Restart applies the new version.`,
  updated: (to: string | undefined, at: number, detail?: string): string =>
    `Updated${to ? ` to ${short(to)}` : ''} on ${utcText(at)}.${detailText(detail)}`,
  inMaintenance: 'The bot is in Maintenance: the new version was started in maintenance, and its normal start was not checked.',
  notOnline: (to: string | undefined, why: string, runs: string): string =>
    `${newVersion(to)} was started but did not come online (${reason(why)}). ${runs} Push a fix, then press Update.`,
  /** Apply is named only for a container that docker never restarted: the bot's screen hides it while docker restarts one, and offers Update either way. Restart, which stops the bot first, is named only for one that is down. */
  startFailed: (to: string | undefined, error: string, answer: AppAnswer): string => {
    const retry = answer.app === 'down' ? 'Restart tries the start again; if it'
      : answer.app === 'unknown' || !confirmedToRun(answer) || answer.restarts?.count ? "Press U Update on the bot's screen to build the new version and try its start again; the bot is offline while its container is replaced. If the bot has stopped by then and the Update only builds it, press R Restart after it. If the start"
        : `Press A Apply on the bot's screen to try the start again; the bot ${answer.app === 'before' ? 'is not stopped first' : 'goes offline while its container is replaced'}. If it`;
    return `${newVersion(to)} was built, but its start failed (${reason(error)}). ${runText(answer, true)} ${retry} fails again, push a fix, then press Update.`;
  },
  wentDown: (to: string | undefined, answer: AppAnswer): string => `${newVersion(to)} was started, but its container did not stay up. ${runText(answer, true)} Push a fix, then press Update.`,
  /** `answer` compares the listed container with the version from before when that one is in place; `before` then means that it holds another. `again`: that version was started, because the bot was down. */
  backNotBuilt: (lane: BackLane, error: string, place: InPlace, answer: AppAnswer, again?: StartedAgain): string => {
    const commit = 'commit' in place ? place.commit : null;
    const starts = answer.app === 'before' || (answer.app === 'down' && !again) ? ' and starts with the next start' : '';
    const placed = commit !== null && commit === lane.to ? ', so the new version is still in place.'
      : commit === lane.from ? `; the version from before is in place${starts}.`
        : `. ${inPlaceText(place)}`;
    return `${wentWrong(lane)} could not be built again (${reason(error)})${placed} ${runText('restarts' in answer ? { ...answer, app: 'other' } : answer, true, again)} Push a fix, then press Update.`;
  },
  backNotStarted: (lane: BackLane, error: string, runs: string): string => `${wentWrong(lane)} was built again, but its start failed: ${sentence(reason(error))} ${runs}`,
  /** `report` is null when the version from before said nothing that ends the check. */
  backNotOnline: (lane: BackLane, report: { state: string; detail?: string } | null): string => {
    const says = !report ? "it has not reported that it is online, so this can't be confirmed"
      : report.detail ? `it says: ${reason(report.detail)}` : silentReason(report.state);
    return `${wentWrong(lane)} was built again and started, but ${sentence(says)}`;
  },
  backWentDown: (lane: BackLane, runs: string): string => `${wentWrong(lane)} was built again and started, but its container did not stay up. ${runs} Push a fix, then press Update.`,
  wentBack: (lane: BackLane, detail?: string): string => `${wentWrong(lane)} was built again and is online.${detailText(detail)}`,
  silent: (boundMs: number): string => `it did not report that it is online within ${Math.round(boundMs / 60_000)} minutes`,
};

/** What is said of a version that reported `held` or `waiting` without a detail. */
export function silentReason(state: string): string {
  return state === 'held' ? 'it stopped trying and gave no reason' : 'it waits for something and did not say what';
}

/**
 * The outcome and the end of the lane, for one save: a lane that stays is the reminder of the start it owes. With
 * `tell` the owner is owed a message, unless the last one sent told the same result of the same commit. A message an
 * earlier Update still owes stays owed. An outcome without a commit leaves `skipCommit` as it is.
 */
export function endUpdate(inst: InstanceConfig, outcome: UpdateOutcome, laneStays: boolean, tell: boolean): void {
  inst.lastUpdate = outcome;
  if (outcome.result === 'updated') delete inst.skipCommit;
  else if (outcome.to) inst.skipCommit = outcome.to;
  const key = `${inst.id}:update:${outcome.result}:${outcome.to ?? outcome.id}`;
  if (tell && !(inst.ownerMessage?.sent && inst.ownerMessage.key === key)) {
    const ended = outcome.result === 'went-back' ? 'the bot went back to the version from before' : 'the bot was not confirmed online then';
    const text = `An update of ${inst.displayName} ended on ${utcText(Date.parse(outcome.finishedAt))}, and ${ended}. ${outcome.text}`;
    inst.ownerMessage = { key, text, sent: false };
  }
  if (laneStays && inst.lane) inst.lane = { ...inst.lane, ended: true };
  else delete inst.lane;
}

export type UpdatePhase = 'building' | 'starting' | 'checking' | 'going-back';
interface RunningUpdate { id: string; phase: UpdatePhase; startedAt: string }

const running = new Map<string, RunningUpdate>();

export function setUpdatePhase(botId: string, lane: InstanceLane, phase: UpdatePhase): void {
  running.set(botId, { id: lane.id, phase, startedAt: lane.startedAt });
}

export function clearUpdatePhase(botId: string): void {
  running.delete(botId);
}

/** What the update-status hook answers: the admitted update that runs now, and how the last one ended. */
export function updateStatus(botId: string): { running: RunningUpdate | null; last: UpdateOutcome | null } {
  return { running: running.get(botId) ?? null, last: containerManager.getBot(botId)?.lastUpdate ?? null };
}

const sending = new Set<string>();
const lastFault = new Map<string, string>();

/**
 * Sends the owner the message an update's end owes. One the bot's hook does not take stays owed, and the bot's
 * next online report calls this again.
 */
export async function tellOwner(botId: string): Promise<void> {
  const bot = containerManager.getBot(botId);
  if (!bot?.ownerMessage || bot.ownerMessage.sent) return;
  const { key, text } = bot.ownerMessage;
  if (sending.has(key)) return;
  sending.add(key);
  try {
    const answer = await (await import('./backupCheck')).notifyOwner(bot, text, key);
    if (answer.dm === 'unsupported') return;
    if (answer.dm !== 'sent') throw new Error(answer.dmError || 'the bot did not take it');
    lastFault.delete(key);
    containerManager.markOwnerMessageSent(botId, key);
  } catch (err) {
    const why = containerManager.scrubbedRecordText(botId, err instanceof Error ? err.message : String(err));
    if (lastFault.get(key) === why) return;
    lastFault.set(key, why);
    console.warn(`[Update] Can't confirm that the owner was told how the update of ${bot.displayName} ended (${why}); the message is sent again when the bot reports that it is online`);
  } finally {
    sending.delete(key);
  }
}
