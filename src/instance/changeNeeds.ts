/**
 * What the changes of a bot need before it uses them: nothing, a start, a restart or a build. Decided from facts alone,
 * without a call of its own; containerManager.ts reads the facts.
 */
import type { BotRunState, MaintenanceHeld, Question } from '../types';

/** What a build used, as it stands in the deployed compose file at x-dbm-built. */
export interface BuiltFacts {
  /** The choice for who can open the web page. */
  web: string;
  /** The fingerprint of the source's address and branch; absent for a bot from a ready image. */
  source?: string;
  /** Each name whose value the build put into the text of the file, by the value's fingerprint; null for one the bot had no setting for. */
  names: Record<string, string | null>;
  /** The hash of the repository's own text of each file that the compose mounts from the bot's folder, by its path in the container; absent when there is none. */
  files?: Record<string, string>;
}

/** Why only a build brings a change in. */
export type BuildReason = 'site' | 'mounts' | 'web' | 'source' | 'place' | 'names' | 'files' | 'unbuilt';

/** The deployed compose file cannot be compared: it is gone, does not read, has no services or is of another bot. */
export interface NotCompared { notCompared: true; unread: string[] }

/** The deployed compose file beside what a build would write now. A fact that cannot be read now shows no difference in its field and stands in `unread`. */
export interface BuildFacts {
  /** Null when the file has no entry of a build that reads. */
  built: BuiltFacts | null;
  /** What cannot be confirmed because a store, the source or a file does not read, a sentence for each fact. */
  unread: string[];
  /** The host of the dev site. */
  site: { deployed: string | null; wanted: string | null };
  /** What the start tells of mounts that differ from the last build's; null when they match. */
  mounts: string | null;
  web: string;
  /** Null for a ready image, and for a source that cannot be read. */
  source: string | null;
  /** The bot's own managed database. `joinCode`: the address is a code that only a build resolves. */
  place: { deployed: boolean; wanted: boolean; joinCode: boolean };
  /** The names in `built` whose setting is another one now. */
  names: string[];
  /** The settings files that are off or removed, while the host has the text delivered last in place of the repository's. */
  files: string[];
}

/** A fact that cannot be read now is `unbuilt`, never no difference. */
export function buildReasons(facts: BuildFacts | NotCompared): BuildReason[] {
  if ('notCompared' in facts) return ['unbuilt'];
  const { built, site, place } = facts;
  const holds: Array<[BuildReason, boolean]> = [
    ['site', site.wanted !== null && site.wanted !== site.deployed],
    ['mounts', facts.mounts !== null],
    ['web', !!built && built.web !== facts.web],
    ['source', !!built && facts.source !== null && built.source !== facts.source],
    ['place', place.joinCode || place.wanted !== place.deployed],
    ['names', facts.names.length > 0],
    ['files', facts.files.length > 0],
    ['unbuilt', !built || facts.unread.length > 0],
  ];
  return holds.filter(([, does]) => does).map(([reason]) => reason);
}

/** Whether the deployed dev site is not wanted any more. */
export const siteGoes = (facts: BuildFacts | NotCompared): boolean => !('notCompared' in facts) && facts.site.deployed !== null && facts.site.wanted === null;

export type SaveNeed = 'none' | 'start' | 'restart' | 'build';
export type SaveQuestion = 'version' | 'unsaved';

/**
 * `starts`: the bot is up afterwards. `because`: why a build is needed. `commit`: the one a build keeps. `asks`: what the
 * person has to say yes to first. `waits`: something that was saved or built before comes into use too, or a setting is
 * saved only in part.
 */
export interface SaveNeeds { need: SaveNeed; starts: boolean; because: BuildReason[]; version: 'kept' | 'newest'; commit?: string; asks: Array<Question & { kind: SaveQuestion }>; waits: boolean; text: string }

/** The bot before the save. */
export interface NeedFacts {
  name: string;
  state: BotRunState;
  held?: MaintenanceHeld;
  /** The app's running container; null when none runs. */
  app: string | null;
  /** A start has a compose file to deploy. */
  deployed: boolean;
  /** An image that the manager built for that file is gone. */
  imageGone: boolean;
  /** The manager built the app's image, so a start in place makes its container new. */
  appBuilt: boolean;
  /** A build recorded what it used, or left its commit on the bot's record: without both, a changed source could pass for the old one. */
  versionRecorded: boolean;
  /** The mark "Not applied" stands. */
  marked: boolean;
  /** A setting is saved only in part. */
  apart: boolean;
  /** Without the changes of the request: why a build is needed, a settings file's text waits, the dev site stands and is not wanted. */
  earlier: { reasons: BuildReason[]; files: boolean; siteGoes: boolean };
}

/** The version a build can keep: the one in place (`commit` is absent for a ready image), or why it cannot be told. */
export type VersionInPlace = { kept: true; commit?: string } | 'unknown';

/** The bot as the save leaves its stores. */
export interface AfterFacts {
  /** Any stored value is another one. */
  changed: boolean;
  settings: boolean;
  reasons: BuildReason[];
  files: boolean;
  siteGoes: boolean;
  /** The request turns the dev site on, which starts a stopped bot. */
  siteOn: boolean;
  accept: SaveQuestion[];
}

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;

function reasonsFor(facts: NeedFacts, after: AfterFacts, runs: boolean): BuildReason[] {
  // The first start of a bot that was never built builds it.
  if (!facts.deployed) return runs ? [...after.reasons.filter(reason => reason === 'source'), 'unbuilt'] : [];
  const gone = facts.imageGone && (runs || after.siteOn) && !after.reasons.includes('unbuilt');
  return gone ? [...after.reasons, 'unbuilt'] : after.reasons;
}

function withoutBuild(facts: NeedFacts, after: AfterFacts, runs: boolean): SaveNeed {
  if (!runs) return after.siteOn ? 'start' : 'none';
  if (after.settings || after.siteGoes || facts.marked || facts.apart) return 'start';
  if (!after.files) return 'none';
  return facts.appBuilt ? 'start' : 'restart';
}

/** The need alone, and whether a build has to know the version in place, which docker tells. */
export function planOf(facts: NeedFacts, after: AfterFacts): { need: SaveNeed; starts: boolean; because: BuildReason[]; asksVersion: boolean } {
  const runs = facts.app !== null && facts.state !== 'off';
  const because = reasonsFor(facts, after, runs);
  const need = because.length > 0 ? 'build' : withoutBuild(facts, after, runs);
  return { need, starts: runs || after.siteOn, because, asksVersion: need === 'build' && !because.includes('source') };
}

const WAITS_TEXT = 'Something that was saved or built before comes into use too.';

function sentence({ name, app, state, deployed }: Pick<NeedFacts, 'name' | 'app' | 'state' | 'deployed'>, need: SaveNeed, starts: boolean, changed: boolean): string {
  const off = app !== null && state === 'off';
  const runs = app !== null && !off;
  if (need === 'build') {
    if (runs) return `Saving builds ${name} again and then restarts it. It stays online while it is built and is offline while it restarts.`;
    if (starts) return `Saving builds ${name} again and starts it.`;
    return off ? `${name} is Off. Saving builds it again and does not restart it. It uses the changes from its next start.`
      : `${name} does not run. Saving builds it again, and it uses the changes from its next start.`;
  }
  if (need !== 'none') return runs ? `Saving restarts ${name}. It is offline while it restarts.` : deployed ? `Saving starts ${name}.` : `Saving builds ${name} and starts it.`;
  if (!changed) return 'Nothing changed.';
  if (runs) return `Saving stores the changes. ${name} needs no restart for them.`;
  return off ? `${name} is Off, so saving does not restart it. It uses the changes from its next start.` : `${name} does not run. It uses the changes from its next start.`;
}

/** Every text that an answer about a save of this bot can have, each with the sentence about what waits, for a screen that keeps room for it. */
export function saveTexts(name: string): string[] {
  const either = [true, false];
  const facts = [{ app: name, state: 'running' as const }, { app: name, state: 'off' as const }, { app: null, state: 'running' as const }];
  const texts = facts.flatMap(fact => either.flatMap(deployed => (['none', 'start', 'build'] as const).flatMap(need => either.flatMap(starts =>
    either.map(changed => sentence({ name, ...fact, deployed }, need, starts, changed))))));
  return [...new Set(texts)].map(text => `${text} ${WAITS_TEXT}`);
}

/** `version`: given when planOf asks for it. */
export function needsOf(facts: NeedFacts, after: AfterFacts, version?: VersionInPlace): SaveNeeds {
  const { need, starts, because, asksVersion } = planOf(facts, after);
  const { name, state, held, app, earlier } = facts;
  const asks: SaveNeeds['asks'] = [];
  let kept: { commit?: string } | null = {};
  if (asksVersion) {
    kept = version && version !== 'unknown' && facts.versionRecorded ? version : null;
    if (!kept) asks.push({ kind: 'version', text: `The manager can't tell which version ${name} has. Saving these changes builds the newest one, so ${name} is updated too. Go on?` });
  } else if (because.includes('source') || (!facts.deployed && need !== 'none')) kept = null;
  if (app !== null && starts && need !== 'none' && state !== 'running' && (held?.state === 'no' || held?.state === 'unknown')) {
    asks.push({
      kind: 'unsaved',
      text: held.state === 'no'
        ? `${name} has changes it could not save yet (${plural(held.guilds, 'server')}, ${plural(held.files, 'file')}). Restarting it now loses them. Go on?`
        : `The manager can't confirm that ${name} saved the changes it holds. Restarting it now loses any it still holds. Go on?`,
    });
  }
  const runs = app !== null && state !== 'off';
  const builtBefore = because.some(reason => reason !== 'unbuilt' && earlier.reasons.includes(reason));
  const waits = facts.apart || builtBefore || (runs && need !== 'none' && (facts.marked || (earlier.files && after.files) || (earlier.siteGoes && after.siteGoes)));
  const text = sentence(facts, need, starts, after.changed);
  return {
    need, starts, because, version: kept ? 'kept' : 'newest', ...(kept?.commit ? { commit: kept.commit } : {}),
    asks: asks.filter(({ kind }) => !after.accept.includes(kind)),
    waits, text: waits && starts && need !== 'none' ? `${text} ${WAITS_TEXT}` : text,
  };
}
