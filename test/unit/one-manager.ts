import { randomUUID } from 'crypto';
import { LOG_BOOT_ID, LogCollector } from '../../src/build/logCollector';
import type { Client, CliResponse } from '../../src/cli/client';
import { TERMINAL_OPTIONS } from '../../src/manager/terminalOptions';
import type { AddForm, BotChanges, ChangesCheck, ConfigOp, EnvHint, LastWorkView, NamedChanges, SourceEnvs } from '../../src/cli/tui/api';
import { setAt } from '../../src/cli/tui/guided';
import { APP_CAPABILITIES, findAppCapabilities, managerEnvKeys, recordEnvKeys } from '../../src/config/appCapabilities';
import { readFirstRepos, repoKey } from '../../src/config/moduleRepos';
import { devSiteMissing } from '../../src/instance/devSite';
import type { GoneWork, WorkOutcome, WorkStep } from '../../src/types';
import { type Frame, listBody, ok, refused } from './m1-fake';

export const OPTIONS_PATH = '/api/manager/terminal-options';
const SILENCE = 'connect ENOENT';

/** What a bot of this manager is made of; GET /api/bots sends the first five and `list`, with the fields of its running operation. */
export interface MadeUpBot {
  id: string; displayName: string; status: 'running' | 'stopped'; pendingApply: boolean; updateAvailable: boolean; env: Record<string, string>;
  /** It has no image, so its next start builds first. */
  needsBuild: boolean;
  /** It reports that it is online while it runs, so an update waits for that report. */
  reportsOnline: boolean;
  /** Further fields of the list. */
  list: Record<string, unknown>;
  /** The answers of its other routes: the rows of its settings beside those of `env`, its settings files, its backups, its containers. */
  vars: Array<Record<string, unknown>>;
  /** The names that a person chose as secrets, and the settings of `env` that a person added: no row of the code describes one of these. */
  chosen?: string[];
  added?: string[];
  /** The settings of `vars` that are hidden only for the value or the choice of a person, as the real manager judges them anew after each save. */
  judged?: string[];
  missing: string[];
  files: Array<Record<string, unknown>>;
  backups: Array<Record<string, unknown>>;
  containers: Array<{ name: string; state: string; status: string; service: string; app: boolean }>;
  /** Further fields of the answers about its settings and about its settings files. */
  envAnswer: Record<string, unknown>;
  filesAnswer: Record<string, unknown>;
  /** Its image names no commit, so a build can't keep the version. */
  noCommit?: boolean;
  /** The highest number that the checks of a save take for a setting, where that is another one than its row says. */
  serverMax?: Record<string, number>;
  /** What the save that runs now does. */
  plan?: ChangesCheck & { ran: boolean; site: 'came' | 'went' | null; request?: string };
}

/**
 * How an ordered failure looks: a refusal with its reason (HTTP 500 unless `status` says otherwise), a connection that
 * breaks, a call that is never answered, an answer that is no JSON, or an operation that is taken on and fails at a step.
 * With 'lost' the manager does what it is asked and its answer does not arrive. A stop and a backup have the one step of their name.
 * An update that fails at "online" goes back when it had a newer version to build; one that fails at "back" fails there too.
 * A StoreFailure is for a save alone; a plain refusal of one leaves no work behind, as before the real manager opens it.
 */
export type Failure = { error: string; status?: number } | 'no answer' | 'lost' | 'hangs' | 'unreadable' | { error: string; atStep: string } | StoreFailure;

/**
 * A save whose store breaks off, so that the manager can't confirm what is saved, or refuses its write. `stored`: the keys of the settings that are
 * saved before it breaks off. `env`: the env store was written and could not be put back when the bot's record refused. `files`: the store of the settings
 * files was, when the env store refused.
 */
export type StoreFailure = { store: 'breaks off'; error: string; stored?: string[] } | { store: 'refuses'; error: string; env?: 'new'; files?: 'new' };

export interface Request { method: string; path: string; body: unknown }

/** An address of code: what the manager has of it, or what it finds there when a person adds it. */
export interface MadeUpSource {
  id: string; url?: string; imageRef?: string; sourceType?: string; branch: string; composeName?: string | null; isCloned: boolean;
  /** The answers of its envs route, and what a scan or a look into the image adds. */
  envs: SourceEnvs; more?: SourceEnvs;
  /** The settings that its compose file gives a value. */
  sets?: string[];
}
const hint = (key: string, over: Partial<EnvHint> = {}): EnvHint => ({ key, displayLabel: key, description: '', defaultValue: '', required: false, sensitive: false, ...over });
export const madeUpSource = (id: string, url: string, over: Partial<MadeUpSource> = {}): MadeUpSource => ({
  id, url, branch: 'main', isCloned: true, ...over,
  envs: {
    success: true, configFiles: [], interactiveSetup: null, moduleRepos: false,
    vars: [hint('DISCORD_TOKEN', { required: true, sensitive: true }), hint('GUILD_ID', { required: true }), hint('CLIENT_ID', { required: true }), hint('LANGUAGE', { displayLabel: 'Language', defaultValue: 'English', advanced: true })],
    ...over.envs,
  },
});
export const POLL = 'https://example.com/somebody/poll-bot';

// What src/instance/addBot.ts refuses of a form, in its words.
interface Problem { key: string; text: string }
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
const HALF = /\p{Surrogate}/u;
const PARTS = {
  files: { path: 'string', body: 'string', readOnly: 'boolean', enabled: 'boolean', defaultHash: 'string' }, repositories: { name: 'string', url: 'string', branch: 'string', githubToken: 'string' },
} as const;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown) => typeof value === 'string';
/** isRequestMark */
const isMark = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(value);

/** Why the form can't be read; null when it can. */
function unreadOf(form: Record<string, unknown>): string | null {
  const isList = (value: unknown, item: (entry: unknown) => boolean) => value === undefined || (Array.isArray(value) && value.every(item));
  const lists = ['files', 'repositories'] as const;
  const { sourceId, name, vars, secrets, keep, request } = form;
  const inParts = (fieldsOf: (entry: Record<string, unknown>, types: Record<string, string>, part: string) => string[]) =>
    lists.flatMap((part) => ((form[part] ?? []) as Array<Record<string, unknown>>).flatMap((entry) => fieldsOf(entry, PARTS[part], part).map((field) => `${part}.${field}`)))[0];
  const shape = !isText(sourceId) ? 'sourceId' : !isText(name) ? 'name' : !isObject(vars) || !Object.values(vars).every(isText) ? 'vars' : !isList(secrets, isText) ? 'secrets'
    : lists.find((part) => !isList(form[part], isObject)) ?? (!isList(keep, isText) ? 'keep' : request !== undefined && !isMark(request) ? 'request' : undefined);
  const wrong = shape ?? inParts((entry, types) => Object.keys(types).filter((field) => (entry[field] !== undefined || field === 'path' || field === 'body') && typeof entry[field] !== types[field]))
    ?? inParts((entry, _types, part) => (part === 'repositories' && entry.keepToken !== undefined && entry.keepToken !== true ? ['keepToken'] : []));
  if (wrong) return `${wrong} has the wrong type`;
  const unknown = Object.keys(form).find((field) => !['form', 'sourceId', 'name', 'vars', 'secrets', ...lists, 'keep', 'request'].includes(field))
    ?? inParts((entry, types, part) => Object.keys(entry).filter((field) => !(field in types) && !(part === 'repositories' && field === 'keepToken')));
  if (unknown) return `the manager does not know its field ${unknown}`;
  return (secrets as string[] | undefined)?.some((key) => !(key in (vars as object))) ? 'secrets names a setting that is not in vars' : null;
}

/** namesRefusal. `saved`: the stored values that read, since a form filled from them sends such a name back. */
function nameProblem(vars: Record<string, string>, offered: string[], url: string | null, saved: Record<string, string> = {}): string | null {
  const names = Object.keys(vars);
  const faults = names.flatMap((name, i) => (offered.includes(name) || name === '' ? [] : /^[0-9]+$/.test(name) ? ['A setting has a name of digits only. Give it a name that begins with a letter.']
    : !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? [`The name of setting ${i + 1} has a character that is not a letter, a digit or "_", or begins with a digit.`]
      : name.length >= 20 && /[0-9]/.test(name) && !(/^[A-Z0-9_]+$/.test(name) && name.includes('_')) ? [`The name of setting ${i + 1} looks like a secret. Put the secret into the value and give the setting a short name.`] : []));
  return faults[0] ?? names.filter((name) => saved[name] !== vars[name]).map((name) => nameFault(name, url)).find((text) => text !== null) ?? null;
}

/** The names of an add that can't be kept as secrets: secretProblems of src/instance/changes.ts, as addBot.ts asks it. */
function addedSecretProblems(secrets: string[], vars: Record<string, string>, url: string | null, chosen: readonly string[] = []): Problem[] {
  return [...new Set(secrets)].filter((key) => key in vars && !chosen.includes(key) && recordEnvKeys(url).includes(key)).map((key) => ({ key, text: `${key} can't be kept as a secret: the manager itself has to read it.` }));
}

function fileProblem(paths: string[]): string | null {
  return paths.flatMap((path, i) => (!path ? ['A settings file has no path.'] : !path.startsWith('/') || path.split('/').includes('..') ? [`The path of the settings file ${path} must begin with "/" and hold no "..".`]
    : paths.indexOf(path) < i ? [`The settings file ${path} is in the list twice.`] : []))[0] ?? null;
}

// What src/instance/changes.ts and src/env/manager.ts say of secrets. Loading the second one makes key material, so their words stand here again.
type SentChanges = BotChanges & { secrets?: string[] };
type Named = NamedChanges & { secrets?: string[] };
const SECRET_NAMES = ['DISCORD_TOKEN', 'API_KEY', 'SECRET', 'PASSWORD', 'TOKEN', ...APP_CAPABILITIES.flatMap((app) => (app.companionDb?.env.url ? [app.companionDb.env.url.toUpperCase()] : []))];
const CREDENTIAL_URL = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s\/@:]*:[^\s\/@]+@/i;
/** isSensitive */
export const isSecret = (key: string, value: string | null, chosen: readonly string[] = []) => chosen.includes(key) || SECRET_NAMES.some((name) => key.toUpperCase().includes(name)) || CREDENTIAL_URL.test(value ?? '');

/** nameFault */
function nameFault(name: string, url: string | null): string | null {
  const why = name === '' ? 'it needs a name' : name.includes('=') ? 'a name has no = in it' : /[\s\0]/.test(name) ? 'a name has no space, line end or NUL character in it'
    : managerEnvKeys(url).has(name) ? 'only the manager writes it' : name === '__proto__' ? 'the env store cannot hold this name' : null;
  return why && `The setting ${name || 'without a name'} can't be saved: ${why}.`;
}

/** chainWord */
const wordOf = (kind: string) => (kind === 'add' ? 'adding' : kind === 'changes' ? 'use of the saved changes' : kind);

/** `request`: the mark of the request that began an add. */
interface Work { request?: string; bot: MadeUpBot; op: string; opId: string; log: LogCollector; failure: { error: string; atStep: string } | null; run: Run; startedAt: string; timer?: NodeJS.Timeout }
/** An operation: it halts where the real one waits for something, and gives back the error it fails with. */
type Run = Generator<void, string | undefined>;

// Each makes the calls on the collector that its namesake in src/docker/containerManager.ts makes, in the same order.
const failsAt = (w: Work, step: string) => (w.failure?.atStep === step ? w.failure.error : undefined);

function* work(w: Work, step: string): Run {
  w.log.step(step);
  w.log.addLog(`${w.op}: ${step}`);
  yield;
  return failsAt(w, step);
}

/** buildGitInstance */
function* building(w: Work): Run {
  const error = (yield* work(w, 'fetch')) ?? (yield* work(w, 'build'));
  if (error === undefined) w.bot.needsBuild = false;
  return error;
}

/** startGitBot */
function* starting(w: Work): Run {
  if (w.bot.needsBuild) {
    const error = yield* building(w);
    if (error !== undefined) return error;
    w.log.closeStep('done', 'build');
    yield;
  }
  return yield* work(w, 'start');
}

/** startBot */
function* start(w: Work): Run {
  if (w.bot.status === 'running' && !w.bot.pendingApply) {
    yield;
    return 'Bot is already running';
  }
  w.log.steps(['start']);
  yield;
  return yield* starting(w);
}

/** restartBot */
function* restart(w: Work): Run {
  w.log.steps(['stop', 'start']);
  const error = yield* work(w, 'stop');
  if (error !== undefined) return error;
  w.log.closeStep(w.bot.status === 'running' ? 'done' : 'not-needed', 'stop');
  yield;
  return yield* starting(w);
}

/** buildBot */
function* build(w: Work): Run {
  w.log.steps(['fetch', 'build']);
  yield;
  return yield* building(w);
}

/** pullAndRebuild: runUpdate, startAndCheck and goBack */
function* update(w: Work): Run {
  const { status, reportsOnline, updateAvailable } = w.bot;
  w.log.steps(['fetch', 'build', ...(status === 'running' ? ['start'] : [])]);
  yield;
  const notBuilt = yield* building(w);
  if (notBuilt !== undefined) {
    w.log.closeStep('failed');
    yield;
    return notBuilt;
  }
  w.log.closeStep('done', 'build');
  yield;
  if (status !== 'running') return undefined;
  if (reportsOnline) w.log.steps(['online']);
  const notStarted = yield* starting(w);
  if (notStarted !== undefined || !reportsOnline) return notStarted;
  const notOnline = (yield* work(w, 'online')) ?? failsAt(w, 'back');
  if (notOnline === undefined || !updateAvailable) return notOnline;
  w.log.closeStep('failed');
  if ((yield* work(w, 'back')) === undefined) {
    w.log.closeStep('done');
    yield;
  }
  return notOnline;
}

/** The use of the saved changes: sheets/M10-14.md, section 6. */
function* changes(w: Work): Run {
  const { need, starts, ran } = w.bot.plan!;
  const label = { start: ran ? 'Restarting' : 'Starting' };
  w.log.steps(['save', ...(need === 'build' ? ['fetch', 'build'] : []), ...(starts ? ['start'] : [])], 'waiting', { save: 'Saving', ...label });
  yield* work(w, 'save');
  const error = need === 'build' ? yield* building(w) : undefined;
  if (error !== undefined || !starts) return error;
  w.log.step('start', label.start);
  yield;
  return failsAt(w, 'start');
}

/** The add of a bot: sheets/M10-16.md, sections 4 and 5. */
function* add(w: Work): Run {
  w.log.steps(['fetch', 'build', 'start'], w.bot.needsBuild ? 'waiting' : 'done');
  if (w.bot.needsBuild) {
    const error = yield* building(w);
    if (error !== undefined) return error;
    w.log.closeStep('done', 'build');
  }
  (w.bot.list.chain as { step: string }).step = 'start';
  return yield* work(w, 'start');
}

const TITLES: Record<string, [good: string, bad: string]> = {
  start: ['was started.', 'could not be started'], restart: ['was restarted.', 'could not be restarted'], build: ['was built. Its next start uses the new build.', 'could not be built'],
};
const UPDATED = 'Updated to 9f8e7d6 on 2026-12-28 10:00 UTC.';
/** An update of a stopped bot. */
const BUILT = 'Built 9f8e7d6. The bot is stopped, as it was before. The new version starts with the next Start.';
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
/** As listOf of src/instance/changes.ts. */
const listOf = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
/** One entry of a kept log: src/instance/work.ts. */
const kept = (message: string) => ({ message, type: 'info', timestamp: Date.UTC(2026, 11, 28, 10) });

interface Operation { run: (w: Work) => Run; done: string; failed: string }
const OPERATIONS: Record<string, Operation | undefined> = {
  start: { run: start, done: 'bot:started', failed: 'bot:start-failed' },
  restart: { run: restart, done: 'bot:restarted', failed: 'bot:restart-failed' },
  build: { run: build, done: 'bot:built', failed: 'bot:build-failed' },
  update: { run: update, done: 'bot:rebuilt', failed: 'bot:pull-failed' },
  // No event tells how it ended: the list does.
  changes: { run: changes, done: 'bot:updated', failed: 'bot:updated' },
  add: { run: add, done: 'bot:updated', failed: 'bot:updated' },
};

const newWork = (bot: MadeUpBot, op: string, opId: string, log: LogCollector, failure: Work['failure']): Work => {
  const w = { bot, op, opId, log, failure, startedAt: new Date().toISOString() } as Work;
  w.run = OPERATIONS[op]!.run(w);
  return w;
};

/** Throws when an operation does not come to the step at which it is ordered to fail. */
function checkFailure(bot: MadeUpBot, op: string, failure: { error: string; atStep: string }): void {
  const trial = newWork({ ...bot }, op, '', new LogCollector(bot.id), failure);
  if (op === 'add') trial.bot.list = { ...bot.list, chain: { step: '' } };
  trial.log.beginOp(op);
  while (!trial.run.next().done);
  trial.log.endOp('failed');
  const steps = trial.log.getSteps();
  if (!steps.some((s) => s.id === failure.atStep && s.state === 'failed')) throw new Error(`the ${op} of ${bot.displayName} has no step "${failure.atStep}": ${steps.map((s) => s.id).join(', ')}`);
}

/** An app that runs while the State is Off counts as one that does not run. */
const isStateOff = ({ list }: MadeUpBot) => (list.maintenance as { state?: string } | null)?.state === 'off';

const shown = ({ id, displayName, status, pendingApply, updateAvailable, list }: MadeUpBot) => ({ id, displayName, status, pendingApply, updateAvailable, ...list });

const row = (key: string, displayLabel: string, value: string, over: Record<string, unknown> = {}) =>
  ({ key, displayLabel, description: '', required: false, sensitive: false, value, isSet: value !== '', ...over });
const HOUR = 3_600_000;
/** The first backup of the made-up world: 2026-12-27 09:00 UTC. */
const NEWEST = Date.UTC(2026, 11, 27, 9);
const dump = (takenAt: number, kind: string) => ({ file: `${kind}-${new Date(takenAt).toISOString().replace(/[:.]/g, '-')}.dump`, size: 18 * 1048576, mtime: takenAt, kind, family: 'main', takenAt });
/** Ten of the newest day, the night of the day before and three of its hours, and one night each of the two days before. */
export const madeUpDumps = () => [
  ...Array.from({ length: 10 }, (_, i) => dump(NEWEST - i * HOUR, i === 5 ? 'daily' : 'hourly')),
  ...[10, 11, 12].map((h) => dump(NEWEST - h * HOUR, 'hourly')), dump(NEWEST - 29 * HOUR, 'daily'), dump(NEWEST - 53 * HOUR, 'daily'), dump(NEWEST - 77 * HOUR, 'daily'),
];
const family = (over: Record<string, unknown> = {}) => ({ family: 'main', enabled: true, hour: 4, paused: false, lastFile: dump(NEWEST, 'hourly').file, lastAt: NEWEST, lastError: null, test: null, alerts: {}, ...over });

export const madeUp = (id: string, displayName: string, over: Partial<MadeUpBot> = {}): MadeUpBot => ({
  id, displayName, status: 'running', pendingApply: false, updateAvailable: false, env: { LANGUAGE: 'English' }, needsBuild: false, reportsOnline: true,
  vars: [
    row('DISCORD_TOKEN', 'Discord Token', '', { required: true, sensitive: true, isSet: true }), row('GUILD_ID', 'Guild Id', '100000000000000001'), row('CLIENT_ID', 'Client Id', '200000000000000001'),
    row('DEVS', 'Devs', '300000000000000001,300000000000000002', { list: true }), row('DISCORD_CLIENT_SECRET', 'Discord Client Secret', '', { sensitive: true }),
    ...['Time zone', 'Command sign', 'Daily message at'].map((label, i) => row(label.toUpperCase().replace(/ /g, '_'), label, ['UTC', '/', '18:00'][i], { advanced: true })),
  ],
  missing: [],
  files: [{ path: '/app/config/welcome.json', body: 'one\ntwo\nthree\n', enabled: true, format: 'json', manifest: null, parsed: null }],
  backups: madeUpDumps(),
  containers: [{ name: `${id}-db-1`, state: 'running', status: 'Up 2 hours', service: 'db', app: false }, { name: `${id}-app-1`, state: 'running', status: 'Up 2 hours', service: 'app', app: true }],
  envAnswer: {},
  filesAnswer: {},
  ...over,
  list: {
    sourceUrl: 'https://example.com/somebody/modular-discord-bot', devSiteChoice: null, lastBuiltCommit: '1a2b3c4d5e6f', hasBeenStarted: true, publicUrl: `https://${id}-bot.example.com`, webUiReady: true, botSettings: true, fleetDb: {}, maintenance: null, cutOp: null, lane: null, behindBy: 0,
    migrate: null, keptOp: null, fenceStuck: null, maintenanceDrift: null, databaseUp: over.status !== 'stopped',
    databaseUsers: [], lastWork: null, failedWork: null, backupRunning: null, onlineWait: null, chain: null,
    fleetBackup: { enabled: true, hour: 4, scoped: true, restoreError: null, main: family(over.status === 'stopped' ? { paused: true } : {}), copy: null },
    devSite: { place: 'served', next: `https://${id}.dev.example.com`, returnAddress: `https://${id}.dev.example.com/auth/discord/callback`, missing: ['the Discord client secret'] },
    ...over.list,
  },
});

/** The bots of design C's made-up world. */
export const madeUpBots = (): MadeUpBot[] => [
  madeUp('community', 'Community Bot'), madeUp('test', 'Test Bot', { status: 'stopped' }), madeUp('music', 'Music Bot', { updateAvailable: true, list: { behindBy: 3, botSettings: false } }),
];

interface LogLine { log: string; timestamp: string }
/** The names that the form of a bot stored, as the list serves them. */
interface Adding { vars: string[]; files: string[]; source: string; mixed: boolean }
/** The fields that readChanges of src/instance/changes.ts knows. */
const FIELDS = ['settings', 'removed', 'secrets', 'files', 'removedFiles', 'webAuth', 'devSite', 'source', 'accept', 'request'];
const STREAM = /^\/api\/bots\/([^/]+)\/containers\/([^/]+)\/logs\/stream\?lines=(\d+)$/;

/** A manager that remembers what it is told. Its answers and its frames have the form of src/webui/routes. */
export class OneManager {
  options: Record<string, string> = Object.fromEntries(TERMINAL_OPTIONS.map((o) => [o.name, o.default]));
  bots: MadeUpBot[];
  /** Every call, in order. */
  readonly requests: Request[] = [];
  /** How long an operation halts each time; null leaves it to advance(). */
  stepMs: number | null = 10;
  readonly client: Client;
  /** Every stream that was asked for, in order, and whether it is closed again. */
  readonly streams: Array<{ path: string; closed: boolean }> = [];
  /** Why the list of the bots cannot be read now; null while it can. */
  listFails: string | null = null;
  version: Record<string, unknown> = { supported: true, bootId: 'boot-1', currentCommit: '7c8d9e0', stamped: true, checked: true, updateAvailable: false, updateInProgress: false, lastUpdate: null };
  secrets: string[] = [];
  /** The values of GET /api/vault/all-values. */
  savedValues: Array<{ key: string; value: string; source: string }> = [];
  /** What the test of a Database URL answers. */
  database: Record<string, unknown> = { ok: true };
  /** What the try of a dev site sees; a site that is off is refused. */
  siteTry: 'login' | 'unsure' = 'login';
  /** How long a bot takes to say that it is online after a start or a restart; null leaves it to online(). */
  onlineMs: number | null = 10;
  goneWork: GoneWork[] = [];
  /** The addresses that the manager knows, and the code that it finds at others. */
  sources: MadeUpSource[] = [];
  web: MadeUpSource[] = [madeUpSource('poll', POLL)];
  /** What is kept of an earlier bot, by the name it had. */
  earlier: Record<string, { reuse?: boolean; envs?: Array<{ key: string; value: string; sensitive?: boolean; source?: string }> }> = {};
  private readonly workLogs = new Map<string, Array<ReturnType<typeof kept>>>();
  /** What ends the stop or the backup of a bot, whose answer comes at its end. */
  private readonly held = new Map<string, () => void>();
  private readonly written = new Map<string, LogLine[]>();
  private readonly readers = new Set<{ id: string; take: (line: LogLine) => void }>();
  private seconds = 0;
  private readonly ordered = new Map<string, Failure>();
  private readonly logs = new Map<string, LogCollector>();
  private readonly work = new Map<string, Work>();
  private readonly windows = new Set<(msg: { type: string; data: unknown }) => void>();

  constructor(o: { bots?: MadeUpBot[]; options?: Record<string, string> } = {}) {
    this.bots = o.bots ?? madeUpBots();
    Object.assign(this.options, o.options);
    this.client = {
      request: (method: string, path: string, opts: { body?: unknown } = {}) => this.request(method, path, opts.body),
      sse: (path: string, onFrame: (frame: Frame) => void, opts: { signal?: AbortSignal } = {}) => {
        const entry = { path, closed: false };
        this.streams.push(entry);
        return this.stream(path, onFrame, opts.signal).finally(() => { entry.closed = true; });
      },
      openWs: (onMessage: (msg: { type: string; data: unknown }) => void, onOpen?: () => void) => this.window(onMessage, onOpen),
    } as unknown as Client;
  }

  /** The next call of this method and path, such as "PUT /api/manager/terminal-options", fails in this way, and only that one. */
  failNext(call: string, failure: Failure): void {
    this.ordered.set(call, failure);
  }

  /** How often a method and path was called. */
  count(method: string, path: string): number {
    return this.requests.filter((r) => r.method === method && r.path === path).length;
  }

  /** The paths of the streams that are open now. */
  open(): string[] {
    return this.streams.filter((s) => !s.closed).map((s) => s.path);
  }

  /** The bot writes a line, a second after the one before it. */
  write(id: string, ...texts: string[]): void {
    for (const log of texts) {
      const line = { log, timestamp: new Date(Date.UTC(2026, 11, 28, 9, 58, this.seconds++)).toISOString().replace('Z', '000000Z') };
      this.written.set(id, [...(this.written.get(id) ?? []), line]);
      for (const reader of [...this.readers]) if (reader.id === id) reader.take(line);
    }
  }

  bot(id: string): MadeUpBot {
    const bot = this.bots.find((b) => b.id === id);
    if (!bot) throw new Error(`the manager has no bot ${id}`);
    return bot;
  }

  steps(id: string): WorkStep[] {
    return this.logs.get(id)?.getSteps() ?? [];
  }

  /** The collector of a bot's operations, whose "steps" event tells of each list of steps. */
  log(id: string): LogCollector {
    const log = this.logs.get(id) ?? new LogCollector(id);
    this.logs.set(id, log);
    return log;
  }

  /** Goes on with the operation to where it halts next: a step has begun, or one has ended and the next has not begun; or ends it. */
  advance(id: string): void {
    const w = this.work.get(id);
    if (!w) throw new Error(`no operation runs on ${id}`);
    clearTimeout(w.timer);
    const { done, value } = w.run.next();
    if (done) return this.end(w, value as string | undefined);
    if (this.stepMs !== null) w.timer = setTimeout(() => this.advance(id), this.stepMs);
  }

  private async request(method: string, path: string, given: unknown): Promise<CliResponse> {
    // Copied as JSON, as the real client sends it.
    const body = given === undefined ? undefined : JSON.parse(JSON.stringify(given));
    this.requests.push({ method, path, body });
    const failure = this.ordered.get(`${method} ${path}`);
    this.ordered.delete(`${method} ${path}`);
    await new Promise((r) => setImmediate(r));
    if (failure === 'no answer') throw new Error(SILENCE);
    if (failure === 'hangs') return new Promise(() => {});
    if (failure === 'unreadable') return ok('<html>');
    if (failure && failure !== 'lost' && 'store' in failure) return JSON.parse(JSON.stringify(this.saveChanges(this.bot(path.split('/')[3]), body as BotChanges, null, failure)));
    if (failure && failure !== 'lost' && !('atStep' in failure)) {
      const known = path === '/api/bots/add' ? this.bots.find((b) => b.list.addForm && b.list.addForm === (body as AddForm | undefined)?.form) : this.bots.find((b) => path === `/api/bots/${b.id}/add/again`);
      return refused(failure.status ?? 500, { success: false, error: failure.error, ...(known ? { id: known.id } : {}) });
    }
    if (failure === 'lost') {
      void this.answer(method, path, body, null);
      throw new Error(SILENCE);
    }
    return JSON.parse(JSON.stringify(await this.answer(method, path, body, failure ?? null)));
  }

  private answer(method: string, path: string, body: unknown, failure: Work['failure']): CliResponse | Promise<CliResponse> {
    if (path === OPTIONS_PATH && method === 'GET') return ok({ success: true, values: this.options, options: TERMINAL_OPTIONS, problems: [] });
    if (path === OPTIONS_PATH && method === 'PUT') return this.saveOptions(body as Record<string, string>);
    if (path === '/api/bots' && method === 'GET') {
      if (this.listFails !== null) return refused(500, { success: false, error: this.listFails });
      const at = Date.now();
      return ok({
        ...listBody(this.bots.map((bot) => ({
          sourceType: 'git', activeOp: this.work.get(bot.id)?.op ?? null, statusCheckedAt: new Date(at).toISOString(),
          ...(bot.status === 'running' && bot.reportsOnline ? { report: { state: this.waits(bot) ? 'starting' : 'online', at } } : {}), ...shown(bot),
        }))) as object, timeZone: 'UTC', goneWork: this.goneWork,
      });
    }
    if (path === '/api/manager/version' && method === 'GET') return ok({ success: true, ...this.version });
    if (path === '/api/vault' && method === 'GET') {
      const entries = this.secrets.map((key) => ({ key, value: '', masked: '****', hidden: true }));
      return ok({ success: true, groups: [{ id: 'standalone', name: 'Standalone', type: 'standalone', entries }] });
    }
    const removed = /^\/api\/bots\/([^/?]+)\?/.exec(path)?.[1];
    if (method === 'DELETE' && removed) return this.remove(removed, new URLSearchParams(path.split('?')[1]));
    const seen = /^\/api\/bots\/([^/]+)\/last-work\/seen$/.exec(path)?.[1];
    if (method === 'PUT' && seen) return this.markSeen(seen, (body as { id: string }).id);
    const [, logOf, which] = /^\/api\/bots\/([^/]+)\/work-log\?which=(last|failed)$/.exec(path) ?? [];
    if (method === 'GET' && logOf) return this.workLog(logOf, which);
    if (method === 'POST' && path.endsWith('/fleet-backups/now')) return this.backUp(this.bot(path.split('/')[3]), failure);
    if (path === '/api/vault/all-values' && method === 'GET') return ok({ success: true, values: this.savedValues });
    const own = this.sourceRoute(method, path, body);
    if (own) return own;
    if (path === '/api/bots/add' && method === 'POST') return this.addBot(body, failure);
    const again = /^\/api\/bots\/([^/]+)\/add\/again$/.exec(path)?.[1];
    if (again && method === 'POST') return this.addAgain(again, body, failure);
    const [, id, what] = /^\/api\/bots\/([^/]+)\/([^/]+|changes\/check|dev-site\/try)$/.exec(path) ?? [];
    const bot = this.bots.find((b) => b.id === id);
    if (!what) return refused(404, { success: false, error: 'Not found' });
    if (!bot) return refused(404, { success: false, error: 'Bot not found' });
    if (method === 'GET' && what === 'env') {
      // A setting that a person added comes as botRows of src/env/envList.ts gives it: without a label, and blank when it is a secret.
      const own = Object.entries(bot.env).map(([key, value]) => {
        const sensitive = isSecret(key, value, bot.chosen);
        return bot.added?.includes(key) ? row(key, '', sensitive ? '' : value, { sensitive, isSet: true }) : row(key, key[0] + key.slice(1).toLowerCase(), sensitive ? '' : value, { sensitive, isSet: value !== '' });
      });
      const described = bot.vars.map((v) => (bot.chosen?.includes(v.key as string) ? { ...v, sensitive: true, value: '' } : v));
      return ok({ success: true, vars: [...described, ...own], tokenVarName: 'DISCORD_TOKEN', valid: !bot.missing.length, missing: bot.missing, undecryptable: [], storeBroken: false, corruptCopies: [], secretKeyProblem: null, ...bot.envAnswer });
    }
    if (method === 'GET' && what === 'config') return ok({ success: true, files: this.filesOf(bot), storeBroken: false, corruptCopies: [], secretKeyProblem: null, ...bot.filesAnswer });
    if (method === 'GET' && what === 'fleet-backups') return ok({ success: true, backups: bot.backups });
    if (method === 'GET' && what === 'containers') return ok({ success: true, containers: bot.containers, appName: id });
    if (what === 'validate-db' && method === 'POST') return ok({ success: true, ...this.database });
    if (what === 'dev-site-choice' && method === 'PUT') {
      bot.list.devSiteChoice = (body as { choice: string | null }).choice;
      return ok({ success: true, devSiteChoice: bot.list.devSiteChoice });
    }
    if (what === 'config' && method === 'PUT') {
      bot.files = (body as { files: MadeUpBot['files'] }).files.map((file) => ({ ...bot.files.find((x) => x.path === file.path), ...file }));
      if (bot.status === 'running') bot.pendingApply = true;
      return ok({ success: true, needsUpdate: false, mountsUnknown: false, ...(bot.pendingApply ? { notApplied: true } : {}) });
    }
    if (what === 'changes/check' && method === 'POST') return this.refusal(bot, body as BotChanges) ?? ok({ success: true, ...this.plan(bot, body as BotChanges) });
    if (what === 'changes' && method === 'POST') return this.saveChanges(bot, body as BotChanges, failure);
    if (what === 'dev-site/try' && method === 'GET') return this.trySite(bot);
    if (what === 'env' && method === 'PUT') return this.saveEnv(bot, body as { vars: Record<string, string>; removed?: string[] });
    if (what === 'web-auth' && method === 'PUT') {
      const { mode } = body as { mode?: string };
      if (mode !== 'auto' && mode !== 'managed' && mode !== 'public') return refused(400, { success: false, error: "mode must be 'auto', 'managed' or 'public'" });
      bot.list.webAuth = mode;
      return ok({ success: true, bot: shown(bot) });
    }
    if (what === 'stop' && method === 'POST') return this.stop(bot, (body ?? {}) as { database?: boolean; botStopped?: boolean }, failure);
    if (OPERATIONS[what] && method === 'POST') return this.begin(bot, what, failure);
    return refused(404, { success: false, error: 'Not found' });
  }

  /** The files of the bot's code in their order, each as it is stored or as the code has it, then the other stored ones: buildBotConfigList of src/env/envList.ts. */
  private filesOf(bot: MadeUpBot): MadeUpBot['files'] {
    const source = this.sources.find((s) => s.id === bot.list.sourceId);
    const offered = (source?.sourceType !== 'docker-image' && source?.envs.configFiles) || [];
    const ofCode: MadeUpBot['files'] = offered.map(({ inContainerPath: path, rawBody: body, defaultHash, format, manifest, parsed, repoReadOnly }) => {
      const file: MadeUpBot['files'][number] = bot.files.find((f) => f.path === path) ?? { path, body, enabled: true, fromTemplate: true, defaultHash, format, manifest, parsed };
      return { ...file, ...(repoReadOnly === undefined || file.readOnly !== undefined ? {} : { repoReadOnly }) };
    });
    return [...ofCode, ...bot.files.filter((f) => !ofCode.some(({ path }) => path === f.path))];
  }

  // The routes that the form of a new bot reads: src/webui/routes/sources.ts and the end of bots.ts.

  private sourceRoute(method: string, path: string, body: unknown): CliResponse | null {
    if (path === '/api/config/serialize' && method === 'POST') {
      const { body: text, ops } = body as { body: string; ops: ConfigOp[] };
      const data = JSON.parse(text) as unknown;
      for (const op of ops) setAt(data, op.path, op.value);
      return ok({ success: true, body: JSON.stringify(data), skipped: [] });
    }
    const shows = ({ envs: _envs, more: _more, sets: _sets, ...source }: MadeUpSource) => ({ sourceType: 'git', ...source });
    if (path === '/api/sources' && method === 'GET') return ok({ success: true, sources: this.sources.map(shows) });
    if (path === '/api/sources' && method === 'POST') {
      const { url, branch } = body as { url: string; branch: string };
      const known = this.sources.find((s) => s.url === url);
      if (known) return refused(409, { success: false, error: 'A source with this URL already exists', source: shows(known) });
      const found = this.web.find((s) => s.url === url);
      if (!found) return refused(500, { success: false, error: `Error: repository '${url}' not found` });
      // A branch that is not there gives the default one.
      const source = { ...found, branch: found.branch.split(' ').includes(branch) ? branch : found.branch.split(' ')[0], isCloned: true };
      this.sources.push(source);
      const { isCloned: _isCloned, ...answer } = shows(source);
      return ok({ success: true, source: answer });
    }
    const [, id, what] = /^\/api\/sources\/([^/?]+)\/(fetch|envs(?:\?.*)?)$/.exec(path) ?? [];
    const source = this.sources.find((s) => s.id === id);
    if (id && !source) return refused(404, { success: false, error: 'Source not found' });
    if (what === 'fetch' && method === 'POST') {
      source!.isCloned = true;
      return ok({ success: true, hasUpdates: false });
    }
    if (source && method === 'GET') {
      const { envs, more } = source;
      return ok(what === 'envs' ? envs : { ...envs, ...more, vars: [...envs.vars ?? [], ...more?.vars ?? []] });
    }
    const asked = new URLSearchParams(path.split('?')[1]);
    const name = asked.get('name') ?? '';
    const earlier = this.earlier[name];
    if (path.startsWith('/api/recover-envs?')) return ok({ success: true, name, envs: earlier?.envs ?? [], vaultBroken: false });
    if (!path.startsWith('/api/validate-name?')) return null;
    if (!/[a-z0-9]/i.test(name)) return ok({ valid: false, errors: ['The name needs at least one letter or digit'] });
    const displayName = this.freeName(name);
    return ok({
      valid: true, errors: [], displayName, sanitizedName: displayName.toLowerCase().replace(/[^a-z0-9]/g, ''), adjusted: displayName !== name, conflicts: displayName === name ? [] : [`a bot is called ${name}`],
      reuseAvailable: !!earlier?.reuse, keptSource: null, envsAvailable: !!earlier?.envs?.length, requestedName: name,
    });
  }

  private freeName(name: string): string {
    let free = name;
    for (let i = 2; this.bots.some((b) => b.displayName === free); i++) free = `${name} ${i}`;
    return free;
  }

  // The one request of sheets/M10-16.md, sections 2, 5 and 8.

  /**
   * Refuses with the status, the text and the problems of addChecked in src/instance/addBot.ts. The checks of a manager that can't store now
   * and of docker are not here: a case orders their answers with failNext.
   */
  private addBot(given: unknown, failure: Work['failure']): CliResponse {
    const old = isObject(given) && UUID.test(String(given.form)) ? this.bots.find((b) => b.list.addForm === given.form) : undefined;
    const no = (status: number, text: string, problems?: Problem[]) => refused(status, { success: false, ...(old ? { id: old.id } : {}), error: text, ...(problems ? { problems } : {}) });
    if (Buffer.byteLength(JSON.stringify(given)) > 2 * 1024 * 1024) return refused(413, { success: false, error: 'The form is too large: more than 2 MB. Nothing was added.' });
    if (!isObject(given)) return no(400, 'The form could not be read: it is no JSON object. Nothing was added.');
    if (!UUID.test(String(given.form))) return no(400, 'The form could not be read: form has the wrong type. Nothing was added.');
    const none = old ? 'Nothing was changed.' : 'Nothing was added.';
    const taken = old && this.notAgain(old);
    if (taken) return taken;
    const unread = unreadOf(given);
    if (unread) return no(400, `The form could not be read: ${unread}. ${none}`);
    const form = given as unknown as AddForm;
    const before = old ? old.list.adding as Adding : null;
    const ownSource = old && ((old.list.sourceId as string | undefined) ?? before!.source);
    if (old && form.sourceId !== '' && form.sourceId !== ownSource) return no(409, `This form belongs to ${old.displayName}, whose code comes from another address. Open a new form for the other address. ${none}`);
    const source = this.sources.find((s) => s.id === (ownSource ?? form.sourceId));
    if (!source) return no(409, `The address of the code is not in the manager's list any more. ${none}`);
    const isImage = source.sourceType === 'docker-image';
    if (!isImage && !source.isCloned) return no(409, `The code is not on this machine yet; get it first. ${none}`);
    if (!old && (!/[a-z0-9]/i.test(form.name) || form.name.toLowerCase().replace(/[^a-z0-9]/g, '') === 'unnamed')) return no(400, `Give the bot a name with at least one letter or digit. ${none}`);
    const url = isImage ? null : source.url ?? null;
    const hints = source.envs.vars ?? [];
    const { saved, lost, hidden } = this.storedOf(old);
    const offered = [...hints.map((v) => v.key), ...Object.keys(saved), ...lost];
    const badName = nameProblem(form.vars, offered, url, saved);
    if (badName) return no(400, `${badName} ${none}`);
    // A blank secret and a blank of a setting that the compose file sets are left out.
    const isBlank = (key: string) => hints.some((v) => v.key === key && v.sensitive) || !!form.secrets?.includes(key) || isSecret(key, null, old?.chosen) || hidden.includes(key) || !!source.sets?.includes(key);
    const vars = Object.fromEntries(Object.entries(form.vars).filter(([key, value]) => value.trim() || !isBlank(key)));
    const secrets = (form.secrets ?? []).filter((key) => key in vars);
    const database = findAppCapabilities(url)?.companionDb?.env;
    const settled = old && database && (old.list.fleetDb || old.list.fleetJoin) ? [database.url, ...(database.mode ? [database.mode.key] : [])] : [];
    const keep = (form.keep ?? []).filter((key) => !(key in vars));

    // keepRefusal and databaseRefusal
    for (const key of keep) {
      if (key in saved) continue;
      if (lost.includes(key)) return no(409, `The stored value of ${key} can't be read any more; ${settled[0] === key ? `enter it in the settings of ${old!.displayName}` : 'type it again'}. ${none}`);
      if (old && key === database?.url && !before!.vars.includes(key)) continue;
      return nameProblem({ [key]: '' }, offered, url) ? no(400, `The form could not be read: keep names a setting that the bot does not have. ${none}`) : no(409, `The manager has no value for ${key} any more; type it again. ${none}`);
    }
    const moved = settled.find((key) => key in vars && vars[key].trim() !== (saved[key] ?? '').trim());
    if (moved) return no(409, `${old!.displayName} has its database by now, so ${moved === settled[0] ? 'the address of its database' : 'where it keeps its data'} can't be changed in this form. ${none}`);

    // changeOf
    const names = before?.vars ?? [];
    const settings = Object.fromEntries(Object.entries(vars).filter(([key]) => !settled.includes(key)));
    const filled = Object.fromEntries([...keep, ...settled].filter((key) => key in saved).map((key) => [key, saved[key]]));
    const mode = database?.mode;
    if (mode && !(mode.key in vars) && !(mode.key in filled)) {
      const elsewhere = mode.key in saved && !names.includes(mode.key);
      filled[mode.key] = elsewhere ? saved[mode.key] : mode.value;
      if (!elsewhere && !settled.includes(mode.key)) settings[mode.key] = mode.value;
    }
    const all: Record<string, string> = { ...filled, ...vars };
    const notShown = hints.filter((v) => v.showWhen && ![v.showWhen.equals].flat().includes((all[v.showWhen.key] ?? '').trim())).map((v) => v.key);
    const stays = names.filter((key) => settled.includes(key) || (!(key in vars) && (keep.includes(key) || notShown.includes(key))));
    const removed = names.filter((key) => !(key in settings) && !stays.includes(key));

    const refusedFor = (problems: Problem[]) => (problems.length ? no(400, `${problems.map((p) => p.text).join(' ')} ${none}`, problems) : null);
    const files = (form.files ?? []).map((file) => ({ ...file, path: file.path.trim() }));
    const badFile = fileProblem(files.map((file) => file.path));
    const wrong = refusedFor(addedSecretProblems(secrets, vars, url, old?.chosen)) ?? refusedFor(this.valueProblems(hints, vars, all)) ?? (badFile ? no(400, `${badFile} ${none}`) : null)
      ?? refusedFor(files.filter((file) => HALF.test(file.body)).map(({ path }) => ({ key: path, text: `The text of the settings file ${path} has half of a character in it.` })));
    if (wrong) return wrong;
    const theirs = files.find(({ path, body }) => before && !before.files.includes(path) && old!.files.some((f) => f.path === path && (f.body !== body || f.bodyUndecryptable)));
    if (theirs) return no(409, `The settings file ${theirs.path} was stored outside this form. Change it in the settings of ${old!.displayName}. ${none}`);
    const empty = refusedFor(files.filter(({ path, body }) => body === '' && old?.files.some((f) => f.path === path && f.bodyUndecryptable))
      .map(({ path }) => ({ key: path, text: `The stored text of the settings file ${path} cannot be read, so an empty text does not replace it. Send its text again, or remove the file.` })));
    if (empty) return empty;
    const repos = form.repositories?.length ? readFirstRepos(form.repositories, source.envs.moduleRepos === true, old?.displayName ?? form.name.trim()) : { repos: [] };
    if ('error' in repos) return no(repos.status, `${repos.error} ${none}`);
    const waiting = (old?.list.firstRepos ?? []) as Array<{ url: string; branch: string; hasToken: boolean }>;
    const firstRepos = repos.repos.map(({ githubToken, ...repo }, i) => {
      const keeps = !githubToken && !!form.repositories![i].keepToken;
      return { id: `r${i}`, ...repo, hasToken: !!githubToken || (keeps && waiting.some((x) => repoKey(x) === repoKey(repo) && x.hasToken)), keeps };
    });
    const bare = firstRepos.find((repo) => repo.keeps && !repo.hasToken);
    if (bare) return no(409, `The manager has no readable token for the module repository ${bare.name} any more; type it again. ${none}`);

    const now = [...Object.keys(vars).filter((key) => key in settings), ...stays];
    if (old && this.keepsPart !== null) {
      // The settings took the form, and the files and the record did not.
      this.storeForm(old, hints, settings, removed, secrets);
      const has = this.storedOf(old);
      old.list.adding = { ...before!, vars: [...new Set([...names, ...now])].filter((key) => key in has.saved || has.lost.includes(key)), mixed: true };
      return no(500, `Only a part of what you changed was saved (${this.keepsPart}). Send the form again.`);
    }
    const bot = old ?? madeUp(randomUUID(), this.freeName(form.name), { status: 'stopped', needsBuild: true, env: {}, vars: [], files: [], backups: [] });
    this.storeForm(bot, hints, settings, removed, secrets);
    const others = bot.files.filter((f) => !before?.files.includes(f.path as string) && !files.some((x) => x.path === f.path));
    bot.files = [...files.map((file) => ({ format: 'json', manifest: null, parsed: null, ...file })), ...others];
    // The record of a bot from an image names no source.
    Object.assign(bot.list, {
      addForm: form.form, adding: { vars: now, files: files.map((f) => f.path), source: source.id, mixed: false }, sourceId: isImage ? undefined : source.id, sourceUrl: source.url ?? null, sourceType: source.sourceType ?? 'git',
      ...(old && !form.repositories ? {} : { firstRepos: firstRepos.map(({ keeps: _keeps, ...repo }) => repo) }),
    });
    bot.needsBuild = true;
    if (old) bot.pendingApply = true;
    else {
      Object.assign(bot.list, { lastBuiltCommit: undefined, hasBeenStarted: false, publicUrl: undefined, webUiReady: undefined, fleetDb: null, fleetBackup: null, devSite: undefined, databaseUp: null });
      this.bots.push(bot);
    }
    return this.goOn(bot, failure, !!old, form.request);
  }

  /** What a bot has stored: the values that read, the names of those that do not, and the names that are hidden. */
  private storedOf(bot: MadeUpBot | undefined): { saved: Record<string, string>; lost: string[]; hidden: string[] } {
    const rows = bot?.vars.filter((v) => v.isSet) ?? [];
    const lost = rows.filter((v) => v.undecryptable).map((v) => v.key as string);
    const keys = [...rows.map((v) => v.key as string), ...Object.keys(bot?.env ?? {})];
    return {
      lost, saved: Object.fromEntries(keys.filter((key) => !lost.includes(key)).map((key) => [key, this.valueOf(bot!, key)!])),
      hidden: keys.filter((key) => rows.some((v) => v.key === key && v.sensitive) || isSecret(key, bot!.env[key] ?? null, bot!.chosen)),
    };
  }

  /** Stores the settings of a form, and leaves every other stored one as it is, whoever stored it. */
  private storeForm(bot: MadeUpBot, hints: EnvHint[], settings: Record<string, string>, removed: string[], secrets: string[]): void {
    const chosen = bot.chosen = [...(bot.chosen ?? []), ...this.newlyChosen(bot, { secrets })].filter((key) => !removed.includes(key));
    const stands = (key: string): Record<string, unknown> | undefined => {
      if (removed.includes(key)) return undefined;
      const v = bot.vars.find((x) => x.key === key && x.isSet);
      const value = bot.env[key];
      return v ? { sensitive: v.sensitive, value: v.value, isSet: true, ...(v.undecryptable ? { undecryptable: true } : {}) } : value === undefined ? undefined : { sensitive: isSecret(key, value, chosen), value, isSet: true };
    };
    const rowFor = (key: string, hint?: EnvHint) => {
      const typed = settings[key];
      const value = typed ?? hint?.defaultValue ?? '';
      const sensitive = !!hint?.sensitive || isSecret(key, value, chosen);
      return { ...(hint ?? { key, displayLabel: '', description: '', required: false }), ...((typed === undefined && stands(key)) || { sensitive, isSet: typed !== undefined, value: sensitive ? '' : value }) };
    };
    const isHint = (key: string) => hints.some((v) => v.key === key);
    const others = [...new Set([...Object.keys(settings), ...bot.vars.filter((v) => v.isSet && !removed.includes(v.key as string)).map((v) => v.key as string)])].filter((key) => !isHint(key));
    const rows = [...hints.map((v) => rowFor(v.key, v)), ...others.map((key) => rowFor(key))];
    for (const key of removed) this.typed.delete(`${bot.id} ${key}`);
    for (const [key, value] of Object.entries(settings)) {
      if (rows.find((v) => v.key === key)!.sensitive) this.typed.set(`${bot.id} ${key}`, value);
      else this.typed.delete(`${bot.id} ${key}`);
    }
    bot.vars = rows;
    bot.env = Object.fromEntries(Object.entries(bot.env).filter(([key]) => !removed.includes(key) && !rows.some((v) => v.key === key)));
    bot.added = bot.added?.filter((key) => key in bot.env);
  }

  /** As unfitValues of src/instance/changes.ts, and formProblems of src/env/envList.ts after it. `all`: the typed values and those that stand without being typed. */
  private valueProblems(hints: EnvHint[], vars: Record<string, string>, all: Record<string, string>): Problem[] {
    const valueIn = (key: string) => (all[key] ?? '').trim();
    const holds = (when: EnvHint['showWhen']) => !when || [when.equals].flat().includes(valueIn(when.key));
    const unfit = Object.entries(vars).flatMap(([key, value]) => (value.includes('\0') ? [{ key, text: `${key} has a NUL character in its value.` }] : HALF.test(value) ? [{ key, text: `${key} has half of a character in its value.` }] : []));
    const missing = hints.filter((v) => !v.autoWired && !v.inactive && holds(v.showWhen) && (v.requiredWhen ? holds(v.requiredWhen) : v.required) && !valueIn(v.key));
    const wrong = Object.keys(vars).flatMap((key) => {
      const row = hints.find((v) => v.key === key);
      const takes = row && valueIn(key) ? this.takes(row, valueIn(key)) : null;
      return takes ? [{ key, text: `${row!.displayLabel || key} takes ${takes}.` }] : [];
    });
    return [...unfit, ...[...missing.map((v) => ({ key: v.key, text: `${v.displayLabel || v.key} is needed.` })), ...wrong].filter((p) => !unfit.some((u) => u.key === p.key))];
  }

  /** What this row takes when it does not take the value; null when it does. */
  private takes({ key, options, inputType, min, step, ...v }: EnvHint, value: string): string | null {
    if (options?.length) return options.some((o) => o.value === value) ? null : `one of: ${options.map((o) => o.value).join(', ')}`;
    if (inputType !== 'number') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return 'a number';
    const max = this.serverMax[key] ?? v.max;
    if ((step !== 1 || /^-?[0-9]+$/.test(value)) && n >= (min ?? -Infinity) && n <= (max ?? Infinity)) return null;
    return `${step === 1 ? 'a whole number' : 'a number'}${min !== undefined ? ` from ${min}${max !== undefined ? ` to ${max}` : ''}` : max !== undefined ? ` of ${max} or less` : ''}`;
  }

  /** The highest number that the checks of an add take for a setting, where that is another one than its row says. */
  serverMax: Record<string, number> = {};

  /** Why the stores keep only a part of a form that is sent again; null while they keep all of it. */
  keepsPart: string | null = null;

  /** againRefusal. Loading chain.ts loads the container manager, so chainOpenText stands here again. */
  private notAgain(bot: MadeUpBot, again = false): CliResponse | null {
    const { id, displayName: name, list } = bot;
    const no = (error: string) => refused(409, { success: false, error, id });
    if (!list.adding) return no(`${name} was added already. Change it in its settings.`);
    const running = this.work.get(id);
    if (running) return no(`${name} is being worked on (${wordOf(running.op)}). Nothing was changed.`);
    const chain = list.chain as { kind: string } | null;
    if (chain) return no(`Its ${wordOf(chain.kind)} has not ended. Wait for it; once nothing works on this bot or on its database, the manager goes on with it or ends it by itself within a minute, unless its disk refuses to save; nothing was changed`);
    const state = (list.maintenance as { state?: string } | null)?.state ?? 'running';
    if (state !== 'running') return no(`${name} is set to ${state === 'off' ? 'Off' : 'Maintenance'}. Press Start first; what is still missing of the add can be tried again after that. Nothing was changed.`);
    return again && (list.adding as Adding).mixed ? no("Can't confirm that all of the changed form was saved. Send the form again.") : null;
  }

  private addAgain(id: string, given: unknown, failure: Work['failure']): CliResponse {
    const bot = this.bots.find((b) => b.id === id);
    if (!bot) return refused(404, { success: false, error: 'Bot not found' });
    const no = this.notAgain(bot, true);
    if (no) return no;
    const request = isObject(given) ? given.request : undefined;
    if (request !== undefined && !isMark(request)) return refused(400, { success: false, id, error: 'The request could not be read: request has the wrong type. Nothing was changed.' });
    return this.goOn(bot, failure, true, request as string | undefined);
  }

  private goOn(bot: MadeUpBot, failure: Work['failure'], again: boolean, request?: string): CliResponse {
    const { opId } = this.begin(bot, 'add', failure, request).body as { opId: string };
    return ok({ success: true, id: bot.id, name: bot.displayName, opId, again });
  }

  /** The route that removes a bot, on a manager in docker mode: a kept data folder is named. */
  private remove(id: string, asked: URLSearchParams): CliResponse {
    if (!this.bots.some((b) => b.id === id)) return refused(404, { success: false, error: 'Bot not found' });
    const running = this.work.get(id);
    if (running) return refused(409, { success: false, error: `Operation '${running.op}' already in progress` });
    this.bots = this.bots.filter((b) => b.id !== id);
    const keepEnv = asked.get('keepEnv') !== 'false';
    return ok({ success: true, vaulted: keepEnv, envDeleted: !keepEnv, ...(asked.get('keepData') !== 'false' ? { keptDataDir: `/data/bots/${id}` } : {}) });
  }

  private saveOptions(change: Record<string, string>): CliResponse {
    const wrong = Object.entries(change).filter(([name, value]) => !TERMINAL_OPTIONS.find((o) => o.name === name)?.values.includes(value));
    if (wrong.length) return refused(400, { success: false, error: `Nothing was saved: ${wrong.map(([name, value]) => `${name} cannot be ${value}`).join('; ')}.` });
    Object.assign(this.options, change);
    return ok({ success: true, values: this.options });
  }

  /** A running bot goes on with what it was started with, so the change waits for a start or a restart. */
  private saveEnv(bot: MadeUpBot, { vars, removed = [] }: { vars: Record<string, string>; removed?: string[] }): CliResponse {
    Object.assign(bot.env, vars);
    for (const key of removed) if (!(key in vars)) delete bot.env[key];
    if (bot.status === 'running') bot.pendingApply = true;
    return ok({ success: true, removed, valid: true, missing: [], ...(bot.pendingApply ? { notApplied: true } : {}) });
  }

  // The routes of sheets/M10-14.md, sections 2, 3, 5 and 8.

  private valueOf(bot: MadeUpBot, key: string): string | undefined {
    const v = bot.vars.find((x) => x.key === key);
    return v?.isSet ? (this.typed.get(`${bot.id} ${key}`) ?? (v.value as string)) || (v.sensitive || bot.chosen?.includes(key) ? 'a stored secret' : '') : bot.env[key];
  }

  /** The secrets that a save stored, which no answer gives. */
  readonly typed = new Map<string, string>();
  /** The plain settings that only the env store has: the settings show them, and the bot still gets what it had before. */
  private readonly apart = new Set<string>();

  /** newlyChosen */
  private newlyChosen(bot: MadeUpBot, { secrets = [] }: SentChanges): string[] {
    return [...new Set(secrets)].filter((key) => !isSecret(key, null, bot.chosen));
  }

  private storeValues(bot: MadeUpBot, { settings = {}, removed = [], devSite, secrets }: SentChanges): void {
    bot.chosen = [...(bot.chosen ?? []), ...this.newlyChosen(bot, { secrets })].filter((key) => !removed.includes(key));
    for (const [key, value] of [...Object.entries(settings), ...removed.map((k) => [k, null] as const)]) {
      const v = bot.vars.find((x) => x.key === key);
      if (v && bot.judged?.includes(key)) v.sensitive = isSecret(key, value, bot.chosen);
      if (!v && value === null) {
        delete bot.env[key];
        bot.added = bot.added?.filter((k) => k !== key);
        this.typed.delete(`${bot.id} ${key}`);
      } else if (!v) {
        if (!(key in bot.env)) bot.added = [...(bot.added ?? []), key];
        bot.env[key] = value!;
      } else Object.assign(v, { isSet: value !== null, value: v.sensitive ? '' : value ?? '', undecryptable: undefined });
      if (value !== null && (v?.sensitive || isSecret(key, value, bot.chosen))) this.typed.set(`${bot.id} ${key}`, value);
      if (value) bot.missing = bot.missing.filter((k) => k !== key);
    }
    if (devSite) bot.list.devSiteChoice = devSite === 'on' ? null : devSite;
    const site = bot.list.devSite as { missing: string[] } | undefined;
    if (site) site.missing = devSiteMissing(findAppCapabilities(bot.list.sourceUrl as string)!.devSite!, Object.fromEntries(['DISCORD_CLIENT_SECRET', 'DEVS', 'CLIENT_ID'].map((key) => [key, this.valueOf(bot, key) ?? ''])));
  }

  /** What the checks before the first store refuse, but for the questions. */
  private refusal(bot: MadeUpBot, body: SentChanges): CliResponse | null {
    const unknown = Object.keys(body).find((field) => !FIELDS.includes(field));
    if (unknown) return refused(400, { success: false, error: `The manager does not know the field ${unknown}. Nothing was saved.` });
    const { settings = {}, removed = [], secrets = [] } = body;
    if (!Array.isArray(secrets) || !secrets.every(isText)) return refused(400, { success: false, error: 'The field secrets has to be a list of names. Nothing was saved.' });
    const running = this.work.get(bot.id);
    if (running) return refused(409, { success: false, error: `${bot.displayName} is being worked on (${running.op === 'changes' ? 'use of the saved changes' : running.op}). Nothing was saved.` });
    const url = (bot.list.sourceUrl as string | undefined) ?? null;
    const both = removed.find((key) => key in settings);
    // A name in `settings` or `removed` is refused before any value is looked at, and that answer has no `problems`.
    const badName = [...Object.keys(settings), ...removed].map((key) => nameFault(key, url)).find((text) => text !== null) ?? (both === undefined ? null : `The setting ${both} can't be saved: the request changes it and removes it.`);
    if (badName) return refused(400, { success: false, error: `${badName} Nothing was saved.` });
    const problems = Object.entries(settings).flatMap(([key, value]) => {
      const v = bot.vars.find((x) => x.key === key);
      const max = bot.serverMax?.[key] ?? v?.max;
      return v?.inputType === 'number' && !(Number(value) >= Number(v.min ?? 0) && Number(value) <= Number(max ?? Infinity)) ? [{ key, text: `${String(v.displayLabel)} takes a whole number from ${String(v.min)} to ${String(max)}.` }] : [];
    });
    const wrong = problems.length ? problems : this.secretProblems(bot, body, url);
    if (wrong.length) return refused(400, { success: false, error: `${wrong.map((p) => p.text).join(' ')} Nothing was saved.`, problems: wrong });
    const { secretKeyProblem: keyProblem } = bot.envAnswer;
    const hasSecret = this.newlyChosen(bot, body).length > 0 || Object.entries(settings).some(([key, value]) => isSecret(key, value, bot.chosen));
    return keyProblem && hasSecret ? refused(409, { success: false, error: `Secrets cannot be saved: ${String(keyProblem)}. Nothing was written.` }) : null;
  }

  /** secretProblems */
  private secretProblems(bot: MadeUpBot, { settings = {}, removed = [], secrets = [] }: SentChanges, url: string | null): Problem[] {
    const isLost = (key: string) => bot.vars.some((v) => v.key === key && v.undecryptable);
    const why = (key: string) => (removed.includes(key) ? 'the request removes it' : bot.chosen?.includes(key) ? null : recordEnvKeys(url).includes(key) ? 'the manager itself has to read it'
      : key in settings ? null : isLost(key) ? "its saved value can't be read. Enter it again" : this.valueOf(bot, key) === undefined ? 'it has no value here and none is saved' : null);
    return [...new Set(secrets)].flatMap((key) => {
      const no = why(key);
      const text = nameFault(key, url) ?? (no && `${key} can't be kept as a secret: ${no}.`);
      return text ? [{ key, text }] : [];
    });
  }

  private plan(bot: MadeUpBot, body: SentChanges): ChangesCheck {
    const name = bot.displayName;
    const isOff = bot.status === 'running' && isStateOff(bot);
    const ran = bot.status === 'running' && !isOff;
    const site = bot.list.devSite as { url?: string; place?: string } | undefined;
    const sent = Object.keys(body.settings ?? {}).length + (body.removed ?? []).length > 0 || !!body.devSite || this.newlyChosen(bot, body).length > 0;
    const on = body.devSite === 'on';
    // The container has the value already, so a choice alone waits for no start.
    const isChoice = this.newlyChosen(bot, body).length > 0 && !body.devSite && !body.removed?.length
      && Object.entries(body.settings ?? {}).every(([key, value]) => this.valueOf(bot, key) === value && !this.apart.has(`${bot.id} ${key}`));
    const after = (key: string) => (body.removed?.includes(key) ? undefined : body.settings?.[key] ?? this.valueOf(bot, key));
    const spec = findAppCapabilities(bot.list.sourceUrl as string)?.devSite;
    const choice = body.devSite ? on : !bot.list.devSiteChoice;
    const comes = !!site && site.place === 'served' && !site.url && choice && !devSiteMissing(spec!, Object.fromEntries(spec!.needs.map((n) => [n.key, after(n.key) ?? '']))).length;
    const build = bot.needsBuild || comes;
    const starts = (ran && ((sent && (!isChoice || build)) || bot.pendingApply)) || (!ran && on);
    const need = build && (starts || sent) ? 'build' : starts ? 'start' : 'none';
    const text = !sent && !starts ? 'Nothing changed.' : ran && !starts ? `Saving stores the changes. ${name} needs no restart for them.` : !ran && starts ? (build ? `Saving builds ${name} again and starts it.` : `Saving starts ${name}.`)
      : isOff ? (build ? `${name} is Off. Saving builds it again and does not restart it. It uses the changes from its next start.` : `${name} is Off, so saving does not restart it. It uses the changes from its next start.`)
      : !ran ? (build ? `${name} does not run. Saving builds it again, and it uses the changes from its next start.` : `${name} does not run. It uses the changes from its next start.`)
      : build ? `Saving builds ${name} again and then restarts it. It stays online while it is built and is offline while it restarts.` : `Saving restarts ${name}. It is offline while it restarts.`;
    const held = (bot.list.maintenance as { held?: { state: string } } | null)?.held?.state === 'no';
    const asks: ChangesCheck['asks'] = [
      ...(build && bot.noCommit ? [{ kind: 'version' as const, text: `The manager can't tell which version ${name} has. Saving these changes builds the newest one, so ${name} is updated too. Go on?` }] : []),
      ...(ran && starts && held ? [{ kind: 'unsaved' as const, text: `${name} has changes it could not save yet (2 servers, 1 file). Restarting it now loses them. Go on?` }] : []),
    ];
    return { need, starts, because: comes ? ['site'] : [], version: bot.noCommit && build ? 'newest' : 'kept', asks, waits: bot.pendingApply && sent, text: bot.pendingApply && sent && need !== 'none' ? `${text} Something that was saved or built before comes into use too.` : text };
  }

  /**
   * The two answers with HTTP 500 out of a work that was opened already: src/instance/changeChain.ts, beginSave and store. The work of a store that broke off
   * has ended when the answer comes; that of one that refused still reads docker then.
   */
  private storeFails(bot: MadeUpBot, changes: SentChanges, failure: StoreFailure): CliResponse {
    const { error } = failure;
    const { settings = {}, removed = [], devSite } = changes;
    const broke = failure.store === 'breaks off';
    const isNew = failure.store === 'refuses' && failure.env === 'new';
    const isPart = isNew || (failure.store === 'refuses' && failure.files === 'new');
    const fresh = this.newlyChosen(bot, changes);
    const chosen = [...(bot.chosen ?? []), ...fresh];
    // The bot gets a plain setting from its record, so one that only the env store has is not saved.
    const stands = (key: string, value?: string) => (isNew && (bot.vars.some((v) => v.key === key && v.sensitive) || isSecret(key, value ?? null, chosen))) || (!this.apart.has(`${bot.id} ${key}`) && this.valueOf(bot, key) === value);
    const isChosen = (bot.list.devSiteChoice ?? 'on') === devSite;
    const part = (saved: boolean): Named => ({
      settings: Object.keys(settings).filter((key) => stands(key, settings[key]) === saved), removed: removed.filter((key) => stands(key) === saved), files: [], ...(fresh.length && isNew === saved ? { secrets: fresh } : {}), ...(devSite && isChosen === saved ? { devSite } : {}),
    });
    const [saved, notSaved] = [part(true), part(false)];
    if (isNew) {
      this.storeValues(bot, { settings, removed, secrets: fresh });
      for (const key of [...notSaved.settings, ...notSaved.removed]) this.apart.add(`${bot.id} ${key}`);
      if (bot.plan!.starts) bot.pendingApply = true;
    }
    if (failure.store === 'breaks off') this.storeValues(bot, { settings: Object.fromEntries((failure.stored ?? []).map((key) => [key, settings[key]])), secrets: fresh.filter((key) => failure.stored?.includes(key)) });
    const told = (names: Named) => [...names.settings, ...(names.secrets ?? []).map((key) => `that ${key} is a secret`), ...names.removed.map((key) => `the removal of ${key}`), ...(names.devSite ? ['the choice for the dev site'] : [])];
    const [yes, no, onlyShown] = [told(saved), told(notSaved), isNew ? [...notSaved.settings, ...notSaved.removed] : []];
    const what = yes.length ? `Only a part of your changes is saved. Saved: ${listOf(yes)}. Not saved: ${listOf(no)}.` : `Your changes are not saved whole. Not saved: ${listOf(no)}.`;
    const earlier = onlyShown.length ? ` The settings show the change of ${listOf(onlyShown)} already, but ${bot.displayName} still gets what it had before.` : '';
    const refusal = !isPart ? `Nothing was saved: ${error}.` : !no.length ? `Your changes are saved, but the save could not be finished: ${error}. Save again.` : `${what}${earlier} The reason: ${error}. Save again.`;
    const text = broke ? `Can't confirm which of your last changes to ${bot.displayName} are saved: ${error}. Open its settings and save again what is missing.` : refusal;

    this.cutWait(bot, 'changes');
    const log = this.log(bot.id);
    const w = newWork(bot, 'changes', randomUUID(), log, null);
    log.beginOp('changes', w.opId);
    log.step('save');
    this.work.set(bot.id, w);
    this.openChain(w);
    const end = () => {
      this.work.delete(bot.id);
      bot.list.chain = null;
      log.endOp('failed', text, bot.status);
      // The real manager names a failed work apart only when its log has lines, and this one has none.
      const { failedWork } = bot.list;
      this.outcome(bot.id, 'changes', 'bad', text, { id: w.opId, startedAt: w.startedAt, steps: log.getSteps(), ...this.markOf(bot) });
      bot.list.failedWork = failedWork;
      for (const tell of [...this.windows]) tell({ type: 'bot:updated', data: shown(bot) });
    };
    if (broke) end();
    else void this.hold(bot.id).then(end);
    return refused(500, { success: false, error: broke ? `Can't confirm which of your changes are saved: ${error}.` : refusal, ...(isPart ? { saved, notSaved } : {}) });
  }

  private saveChanges(bot: MadeUpBot, body: SentChanges, failure: Work['failure'], store?: StoreFailure): CliResponse {
    const no = this.refusal(bot, body);
    if (no) return no;
    const { accept = [], request, ...changes } = body;
    const plan = this.plan(bot, changes);
    const asks = plan.asks.filter((a) => !accept.includes(a.kind));
    if (asks.length) return refused(409, { success: false, error: asks[0].text, asks });
    const fresh = this.newlyChosen(bot, changes);
    const saved: Named = { settings: Object.keys(changes.settings ?? {}), removed: changes.removed ?? [], files: [], ...(fresh.length ? { secrets: fresh } : {}), ...(changes.devSite ? { devSite: changes.devSite } : {}) };
    if (!Object.keys(changes).length && plan.need === 'none') return ok({ success: true, need: 'none', saved });
    const hadSite = !!(bot.list.devSite as { url?: string } | undefined)?.url;
    bot.plan = { ...plan, ran: bot.status === 'running' && !isStateOff(bot), site: plan.because.includes('site') ? 'came' : hadSite && changes.devSite && changes.devSite !== 'on' ? 'went' : null, ...(request ? { request } : {}) };
    if (store) return this.storeFails(bot, changes, store);
    if (failure) checkFailure(bot, 'changes', failure);
    this.storeValues(bot, changes);
    for (const entry of [...this.apart]) if (entry.startsWith(`${bot.id} `)) this.apart.delete(entry);
    if (plan.starts) bot.pendingApply = true;
    const { opId } = this.begin(bot, 'changes', failure).body as { opId: string };
    return ok({ success: true, opId, need: plan.need, starts: plan.starts, saved, missing: bot.missing });
  }

  private trySite(bot: MadeUpBot): CliResponse {
    const site = bot.list.devSite as { url?: string; missing: string[] };
    const name = bot.displayName;
    if (!site.url || bot.list.devSiteChoice) return refused(409, { success: false, error: `The dev site of ${name} is off, so there is no address to try.`, missing: site.missing });
    return ok({
      success: true, state: this.siteTry, text: this.siteTry === 'login' ? `The address ${site.url} answers and asks for the server's login. What ${name} shows behind the login was not tried.`
        : `Can't confirm that the dev site of ${name} opens: the server has no valid certificate for its address yet.`,
    });
  }

  private begin(bot: MadeUpBot, op: string, failure: Work['failure'], request?: string): CliResponse {
    const running = this.work.get(bot.id);
    if (running) return refused(409, { success: false, error: `Operation '${running.op}' already in progress` });
    if (failure) checkFailure(bot, op, failure);
    this.cutWait(bot, op);
    const log = this.log(bot.id);
    const opId = randomUUID();
    log.beginOp(op, opId);
    const w = Object.assign(newWork(bot, op, opId, log, failure), request ? { request } : {});
    this.work.set(bot.id, w);
    if (op === 'add') bot.list.chain = { id: opId, kind: op, step: 'build', startedAt: w.startedAt, before: { state: 'running', ran: bot.status === 'running' }, ...(request ? { request } : {}) };
    if (op === 'changes') this.openChain(w);
    this.advance(bot.id);
    return ok({ success: true, message: `The ${op} began`, opId });
  }

  private openChain({ bot, op, opId, startedAt }: Work): void {
    bot.list.chain = { id: opId, kind: op, step: 'save', startedAt, before: { state: (bot.list.maintenance as { state?: string } | null)?.state ?? 'running', ran: bot.plan!.ran }, ...this.markOf(bot) };
  }

  /** The mark that the request of the save gave, for its chain and its outcome. */
  private markOf(bot: MadeUpBot): Pick<LastWorkView, 'request'> {
    return bot.plan?.request ? { request: bot.plan.request } : {};
  }

  private waits(bot: MadeUpBot): boolean {
    return !!(bot.list.lastWork as LastWorkView | null)?.waits;
  }

  /** Stores how a work ended, with its lines. */
  outcome(id: string, kind: string, outcome: WorkOutcome, text: string, over: Partial<LastWorkView> = {}, lines: string[] = [text]): LastWorkView {
    const { list } = this.bot(id);
    const at = new Date().toISOString();
    const work: LastWorkView = { id: randomUUID(), kind, by: 'person', outcome, text, startedAt: at, endedAt: at, seen: false, steps: [], log: true, ...over };
    list.lastWork = work;
    if (outcome === 'bad') list.failedWork = { id: work.id, kind, endedAt: work.endedAt };
    // endsAdd
    if (outcome === 'good' && !work.waits && work.steps.some((s) => (s.id === 'start' || s.id === 'ready') && s.state === 'done') && !this.bot(id).pendingApply && !(list.adding as Adding | null)?.mixed) list.adding = null;
    this.workLogs.set(work.id, lines.map(kept));
    return work;
  }

  /** The bot says that it is online, or `tail` tells how else the wait for that ended. */
  online(id: string, outcome: WorkOutcome = 'good', tail = 'It is online.'): void {
    const { list } = this.bot(id);
    const { waits: _waits, ...work } = list.lastWork as LastWorkView;
    const state = { good: 'done', bad: 'failed', unsure: 'not-reached' }[outcome] as WorkStep['state'];
    list.onlineWait = null;
    this.outcome(id, work.kind, outcome, work.text.replace(WAITS, tail), { ...work, outcome, text: work.text.replace(WAITS, tail), endedAt: new Date().toISOString(), steps: work.steps.map((s) => (s.id === 'online' ? { ...s, state } : s)) }, this.workLogs.get(work.id)?.map((l) => l.message));
  }

  private cutWait(bot: MadeUpBot, op: string): void {
    if (this.waits(bot)) this.online(bot.id, 'unsure', `Can't confirm that it is online: its ${op} began before it said so.`);
  }

  private markSeen(id: string, workId: string): CliResponse {
    const gone = this.goneWork.find((g) => g.botId === id);
    if (gone) {
      this.goneWork = this.goneWork.filter((g) => g !== gone);
      return ok({ success: true, seen: true });
    }
    const move = this.bot(id).list.migrateLast as { at?: string } | null | undefined;
    if (move?.at === workId) {
      this.bot(id).list.migrateLast = { ...move, seen: true };
      return ok({ success: true, seen: true });
    }
    const work = this.bot(id).list.lastWork as LastWorkView | null;
    if (work?.id !== workId || work.waits) return ok({ success: true, seen: false });
    this.bot(id).list.lastWork = { ...work, seen: true };
    return ok({ success: true, seen: true });
  }

  private workLog(id: string, which: string): CliResponse {
    const { lastWork, failedWork } = this.bot(id).list as { lastWork: LastWorkView | null; failedWork: { id: string } | null };
    const work = which === 'last' ? lastWork : failedWork;
    if (!work) return ok({ success: true, work: null, lines: [] });
    if (which === 'last' && !lastWork!.log) return ok({ success: true, work, lines: null, why: 'The lines of this work were not kept.' });
    return ok({ success: true, work, lines: this.workLogs.get(work.id) ?? [] });
  }

  /** Holds the answer until its time has passed or release() is called. */
  private hold(id: string): Promise<void> {
    return new Promise((resolve) => {
      this.held.set(id, () => { this.held.delete(id); resolve(); });
      if (this.stepMs !== null) setTimeout(() => this.held.get(id)?.(), this.stepMs * 3);
    });
  }

  /** Ends the stop or the backup that a bot waits for. */
  release(id: string): void {
    const end = this.held.get(id);
    if (!end) throw new Error(`nothing is held on ${id}`);
    end();
  }

  /** The stop route of src/webui/routes/bots.ts, which answers at the end. */
  private async stop(bot: MadeUpBot, { database, botStopped }: { database?: boolean; botStopped?: boolean }, failure: Work['failure']): Promise<CliResponse> {
    const running = this.work.get(bot.id);
    if (running) return refused(409, { success: false, error: `Operation '${running.op}' already in progress` });
    const up = bot.status === 'running';
    if (up && botStopped) return refused(400, { success: false, error: 'Docker runs app for this bot now, so nothing was stopped' });
    if (!up && !database) return refused(400, { success: false, error: 'Bot is not running' });
    if (!up && bot.list.databaseUp === false) return refused(400, { success: false, error: 'The bot and its database are stopped already' });
    this.cutWait(bot, 'stop');
    this.work.set(bot.id, newWork(bot, 'start', randomUUID(), new LogCollector(bot.id), null));
    this.work.get(bot.id)!.op = 'stop';
    await this.hold(bot.id);
    this.work.delete(bot.id);
    const name = bot.displayName;
    if (failure) {
      this.outcome(bot.id, 'stop', 'bad', `${name} could not be stopped: ${failure.error}`);
      return refused(400, { success: false, error: `The stop failed: ${failure.error}` });
    }
    bot.status = 'stopped';
    if (database) bot.list.databaseUp = false;
    this.outcome(bot.id, 'stop', 'good', !up ? `The database of ${name} was stopped.` : database ? `${name} and its database were stopped.` : `${name} was stopped. Its database keeps running.`);
    return ok({ success: true, bot: shown(bot) });
  }

  /** The route of "Back up now", which takes no lock of the bot. */
  private async backUp(bot: MadeUpBot, failure: Work['failure']): Promise<CliResponse> {
    if (bot.list.backupRunning) return ok({ success: false, error: 'A backup, a restore or another operation on this database is in progress; wait for it to finish. No backup was made' });
    bot.list.backupRunning = { id: randomUUID(), startedAt: new Date().toISOString() };
    await this.hold(bot.id);
    bot.list.backupRunning = null;
    if (failure) {
      this.outcome(bot.id, 'backup', 'bad', `The backup of ${bot.displayName} failed: ${failure.error}`);
      return ok({ success: false, error: `The backup failed: ${failure.error}` });
    }
    const made = dump(NEWEST + HOUR, 'hourly');
    bot.backups = [made, ...bot.backups];
    const { main } = bot.list.fleetBackup as { main: Record<string, unknown> };
    Object.assign(main, { lastFile: made.file, lastAt: made.takenAt });
    this.outcome(bot.id, 'backup', 'good', `The backup of ${bot.displayName} is made: ${made.file}`);
    return ok({ success: true, file: made.file });
  }

  private end(w: Work, error?: string): void {
    const { bot, op, opId, log } = w;
    this.work.delete(bot.id);
    if (op === 'changes' || op === 'add') bot.list.chain = null;
    if (error === undefined) {
      if (op === 'start' || op === 'restart' || op === 'add') bot.status = 'running';
      if (op === 'add') Object.assign(bot.list, { lastBuiltCommit: '1a2b3c4d5e6f', hasBeenStarted: true });
      if (op === 'update') bot.updateAvailable = false;
      // A running bot goes on with its old build until a start or a restart.
      bot.pendingApply = op === 'build' && bot.status === 'running';
      const site = bot.list.devSite as { url?: string; next?: string; missing: string[] } | undefined;
      if (op === 'changes' && bot.plan!.starts) {
        bot.status = 'running';
        if (site && (bot.list.devSiteChoice || site.missing.length)) delete site.url;
        else if (site && bot.plan!.need === 'build') site.url = site.next;
      }
    }
    delete bot.list.status;
    if (error !== undefined && (op === 'start' || op === 'restart' || op === 'changes') && w.failure?.atStep === 'start') {
      bot.status = 'stopped';
      bot.list.status = 'error';
    }
    log.endOp(error === undefined ? 'done' : 'failed', error, bot.status);
    this.store(w, error);
    const { done, failed } = OPERATIONS[op]!;
    for (const tell of [...this.windows]) tell(op === 'changes' || op === 'add' ? { type: done, data: shown(bot) } : error === undefined ? { type: done, data: { ...shown(bot), opId } } : { type: failed, data: { id: bot.id, opId, error } });
  }

  private store({ bot, op, opId, log, startedAt, request }: Work, error?: string): void {
    const name = bot.displayName;
    const steps = log.getSteps();
    const lines = log.getLogs().map((l) => l.message);
    if (op === 'changes') return this.storeChanges(bot, { id: opId, startedAt, steps, ...this.markOf(bot) }, lines, error);
    if (op === 'add') return this.storeAdd(bot, { id: opId, startedAt, steps, ...(request ? { request } : {}) }, lines, error);
    if (op === 'update') {
      const text = error === undefined ? (bot.status === 'running' ? UPDATED : BUILT) : `The update to 9f8e7d6 failed: ${error} Push a fix, then press Update.`;
      const back = steps.some((s) => s.id === 'back' && s.state === 'done');
      bot.list.lastUpdate = { result: error === undefined ? 'updated' : back ? 'went-back' : 'failed', text, finishedAt: new Date().toISOString() };
      this.outcome(bot.id, op, error === undefined ? 'good' : 'bad', text, { startedAt, steps }, error === undefined ? lines : [...lines, text]);
      return;
    }
    const [good, bad] = TITLES[op];
    if (error === undefined && op !== 'build' && bot.list.fleetDb) {
      bot.list.databaseUp = true;
      Object.assign((bot.list.fleetBackup as { main?: object } | null)?.main ?? {}, { paused: false });
    }
    const waits = error === undefined && bot.reportsOnline && (op === 'start' || op === 'restart');
    if (!waits) {
      this.outcome(bot.id, op, error === undefined ? 'good' : 'bad', error === undefined ? `${name} ${good}` : `${name} ${bad}: ${error}`, { startedAt, steps }, error === undefined ? lines : [...lines, error]);
      return;
    }
    this.waitForOnline(bot, op, `${name} ${good}`, { startedAt, steps }, lines);
  }

  /** The outcomes of sheets/M10-16.md, section 8. */
  private storeAdd(bot: MadeUpBot, work: Pick<LastWorkView, 'id' | 'startedAt' | 'steps' | 'request'>, lines: string[], error?: string): void {
    const name = bot.displayName;
    if (error === undefined) return this.waitForOnline(bot, 'add', `${name} was added and started.`, work, lines);
    bot.list.status = 'error';
    const text = work.steps.some((s) => s.id === 'build' && s.state === 'done') ? `${name} was added and built, but it could not be started: ${error}` : `${name} was added, but it could not be built: ${error}`;
    this.outcome(bot.id, 'add', 'bad', text, work, [...lines, error]);
  }

  /** The outcomes of sheets/M10-14.md, section 7. */
  private storeChanges(bot: MadeUpBot, work: Pick<LastWorkView, 'id' | 'startedAt' | 'steps' | 'request'>, lines: string[], error?: string): void {
    const { need, starts, ran, site: became } = bot.plan!;
    const { steps } = work;
    const [name, SAVED] = [bot.displayName, 'Your changes are saved'];
    if (error !== undefined) {
      const failed = steps.some((s) => s.id === 'build' && s.state === 'failed') ? `The build failed: ${error}` : `The start failed: ${error}`;
      const text = this.dockerSilent ? `${SAVED}. Can't confirm whether ${name} runs: docker did not answer. ${failed}` : bot.status === 'running' ? `${SAVED}, but ${name} still runs with the old ones. ${failed}`
        : `${SAVED}, but ${name} is not running. ${failed}`;
      this.outcome(bot.id, 'changes', this.dockerSilent ? 'unsure' : 'bad', text, work, [...lines, error]);
      return;
    }
    if (!starts && need === 'none' && ran) {
      this.outcome(bot.id, 'changes', 'good', `${SAVED}. ${name} needs no restart for them.`, work, lines);
      return;
    }
    if (!starts) {
      const off = isStateOff(bot) && bot.status === 'running';
      const text = need === 'build' ? `${SAVED} and ${name} was built with them. ${off ? 'It is Off, so it was not restarted. ' : ''}It uses them` : off ? `${SAVED}. ${name} is Off, so it was not restarted. It uses them` : `${SAVED}. ${name} uses them`;
      this.outcome(bot.id, 'changes', 'good', `${text} from its next start.`, work, lines);
      return;
    }
    const site = bot.list.devSite as { url?: string } | undefined;
    const text = `${SAVED} and ${name} was ${ran ? 'restarted' : 'started'} with them.${became === 'came' && site?.url ? ` The address of its dev site is ${site.url}.` : became === 'went' ? ' Its dev site is off.' : ''}`;
    this.waitForOnline(bot, 'changes', text, work, lines);
  }

  /** Whether docker says nothing when a save has failed. */
  dockerSilent = false;

  private waitForOnline(bot: MadeUpBot, op: string, text: string, began: Pick<LastWorkView, 'startedAt' | 'steps' | 'request'> & { id?: string }, lines: string[]): void {
    const work = this.outcome(bot.id, op, 'unsure', `${text} ${WAITS}`, { ...began, waits: true, steps: [...began.steps, { id: 'online', label: 'Waiting until it is online', state: 'working' }] }, lines);
    bot.list.onlineWait = { id: work.id, since: Date.now(), until: Date.now() + 600_000 };
    if (this.onlineMs !== null) setTimeout(() => { if ((bot.list.lastWork as LastWorkView).id === work.id && this.waits(bot)) this.online(bot.id); }, this.onlineMs);
  }

  /** The route of a container's log: the last lines, then each new one; docker logs of a container that is down ends after them. */
  private containerLog(id: string, container: string, tail: number, onFrame: (frame: Frame) => void, signal?: AbortSignal): Promise<'end'> {
    const take = (line: LogLine) => onFrame({ event: 'log', data: { ...line } });
    onFrame({ event: 'connected', data: { message: 'Connected' } });
    if (!this.bot(id).containers.find((c) => c.name === container)!.app) {
      take({ log: `a line of ${container}`, timestamp: '2026-12-28T09:00:00.000000000Z' });
      onFrame({ event: 'end', data: { code: 0 } });
      return Promise.resolve('end');
    }
    for (const line of (this.written.get(id) ?? []).slice(-tail)) take(line);
    if (this.bot(id).status !== 'running') {
      onFrame({ event: 'end', data: { code: 0 } });
      return Promise.resolve('end');
    }
    return new Promise((_resolve, reject) => {
      const reader = { id, take };
      this.readers.add(reader);
      signal?.addEventListener('abort', () => {
        this.readers.delete(reader);
        reject(new Error('This operation was aborted'));
      });
    });
  }

  /** The build-logs route: what was logged, the steps, then the end, or the status and all that follows. */
  private stream(path: string, onFrame: (frame: Frame) => void, signal?: AbortSignal): Promise<'end'> {
    const asked = STREAM.exec(path);
    if (asked) {
      const [, botId, container, tail] = asked;
      const known = this.bots.find((b) => b.id === botId)?.containers.some((c) => c.name === container);
      return known ? this.containerLog(botId, container, Number(tail), onFrame, signal) : Promise.reject(new Error(`SSE ${path} returned 404`));
    }
    const id = /^\/api\/bots\/([^/]+)\/build-logs$/.exec(path)?.[1];
    const bot = this.bots.find((b) => b.id === id);
    if (!bot) return Promise.reject(new Error(`SSE ${path} returned 404`));
    const send = (data: object) => onFrame({ event: 'message', data: JSON.parse(JSON.stringify({ ...data, bootId: LOG_BOOT_ID })) });
    const log = this.logs.get(bot.id);
    if (!log || log.opState === 'idle') {
      send({ type: 'idle', status: bot.status, timestamp: Date.now() });
      return Promise.resolve('end');
    }
    const about = { op: log.opName, opId: log.opId };
    const sendSteps = () => send({ type: 'steps', ...about, steps: log.getSteps(), timestamp: Date.now() });
    const sendEnd = () => send({
      type: log.opState, ...about, durationMs: log.opEndedAt - log.opStartedAt, finalStatus: log.opEndStatus, currentStatus: bot.status, timestamp: log.opEndedAt,
      ...(log.opState === 'failed' ? { error: log.opError } : {}),
    });
    for (const line of log.getLogs()) send(line);
    if (log.getSteps().length > 0) sendSteps();
    if (log.opState !== 'running') {
      sendEnd();
      return Promise.resolve('end');
    }
    send({ type: 'status', op: log.opName, startedAt: log.opStartedAt, sinceLastLogMs: Date.now() - log.lastActivityAt, timestamp: Date.now() });
    return new Promise((resolve, reject) => {
      const stop = () => {
        log.off('log', send);
        log.off('steps', sendSteps);
        log.off('op', onOp);
      };
      const onOp = () => {
        stop();
        sendEnd();
        resolve('end');
      };
      log.on('log', send);
      log.on('steps', sendSteps);
      log.on('op', onOp);
      signal?.addEventListener('abort', () => {
        stop();
        reject(new Error('This operation was aborted'));
      });
    });
  }

  private window(onMessage: (msg: { type: string; data: unknown }) => void, onOpen?: () => void) {
    setImmediate(() => {
      this.windows.add(onMessage);
      onOpen?.();
    });
    return { close: () => { this.windows.delete(onMessage); }, send: () => true };
  }
}
