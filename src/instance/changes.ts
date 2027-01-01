/**
 * The changes of a bot that one request carries: its shape, the checks before anything is stored, and the stores as they
 * would be afterwards. No text of an answer quotes a value.
 */
import { getDeploymentMode } from '../casaos/detector';
import { findAppCapabilities, managerEnvKeys, recordEnvKeys } from '../config/appCapabilities';
import * as configFileManager from '../config/configFileManager';
import * as containerManager from '../docker/containerManager';
import type { BotStores, ChangesToStore, DockerFacts, StoreEnd } from '../docker/containerManager';
import { valueProblems, withDefaultHashes } from '../env/envList';
import * as envManager from '../env/manager';
import { urlPassword } from '../config/secretText';
import * as sourceManager from '../source/sourceManager';
import type { DeploymentMode, InstanceConfig } from '../types';
import { beingWorkedOn, chainRefusal } from './chain';
import { AfterFacts, buildReasons, NeedFacts, needsOf, planOf, SaveNeeds, SaveQuestion, siteGoes, VersionInPlace } from './changeNeeds';
import { devSiteMissing, devSitePlace, NO_WEB_PAGES } from './devSite';

/** `was`: the hash of the stored text that the form showed (storedHash of GET /:id/config), null for a file that is not stored. A file without `body` keeps its text. */
export interface FileChange { path: string; body?: string; readOnly?: boolean; enabled?: boolean; was: string | null }

export interface BotChanges {
  settings?: Record<string, string>;
  removed?: string[];
  /** The names of settings that are kept as secrets from now on, whatever they are called. One without a value in `settings` keeps its stored one. */
  secrets?: string[];
  files?: FileChange[];
  removedFiles?: Array<{ path: string; was: string | null }>;
  webAuth?: 'auto' | 'managed' | 'public';
  /** on: the stored choice goes away; none: this bot needs no dev site. */
  devSite?: 'on' | 'off' | 'none';
  /** The id of a source in the list. */
  source?: string;
  /** The questions the person said yes to. */
  accept?: SaveQuestion[];
  /** A mark that the window makes up for its request; the work of the save has it, on its chain and on its outcome. */
  request?: string;
}

/** The body of a request with these changes is over 2 MB, or cut or damaged. */
export const CHANGES_BODY = {
  tooLarge: 'The changes are too large to send at once: more than 2 MB. Nothing was saved.',
  damaged: 'The changes arrived damaged, so they could not be read. Send them again. Nothing was saved.',
};

const NOTHING_SAVED = 'Nothing was saved.';

type Problem = { key: string; text: string };
export interface Refusal { status: number; body: { success: false; error: string; problems?: Problem[]; asks?: SaveNeeds['asks'] } }
export class RefusedChanges extends Error {
  constructor(readonly refusal: Refusal) { super(refusal.body.error); }
}

/** Refuses with this text; a text of another route that ends with "nothing was changed" keeps its ending. */
function refuse(status: number, text: string, problems?: Problem[]): never {
  const told = /nothing was (saved|changed|written)\.?$/i.test(text) ? text : `${text}${/[.!?]$/.test(text) ? '' : '.'} ${NOTHING_SAVED}`;
  throw new RefusedChanges({ status, body: { success: false, error: told, ...(problems ? { problems } : {}) } });
}
function refuseWith(refusal: { error: string } | null): void {
  if (refusal) refuse(409, refusal.error);
}

const has = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const listOf = (items: string[]): string => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

// ─── The shape ───

type Check = (value: unknown) => boolean;
const isText: Check = value => typeof value === 'string';
const isFlag: Check = value => value === undefined || typeof value === 'boolean';
const isHash: Check = value => value === null || isText(value);
const oneOf = (...choices: string[]): Check => value => choices.includes(value as string);
const listWith = (item: Check): Check => value => Array.isArray(value) && value.every(item);

/** The mark that a window makes up for its request. */
export const isRequestMark: Check = value => typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(value);

const FIELDS: Record<keyof BotChanges, [Check, string]> = {
  settings: [value => isObject(value) && Object.values(value).every(isText), 'names with a text each'],
  removed: [listWith(isText), 'a list of names'],
  secrets: [listWith(isText), 'a list of names'],
  files: [listWith(isObject), 'a list of files'],
  removedFiles: [listWith(isObject), 'a list of files, each with path and was'],
  webAuth: [oneOf('auto', 'managed', 'public'), 'auto, managed or public'],
  devSite: [oneOf('on', 'off', 'none'), 'on, off or none'],
  source: [isText, 'the id of a source'],
  accept: [listWith(oneOf('version', 'unsaved')), 'a list of version and unsaved'],
  request: [isRequestMark, '8 to 64 letters, digits or hyphens'],
};
const REMOVED_FILE_FIELDS: Record<string, [Check, string]> = { path: [isText, 'a text'], was: [isHash, 'a hash or null'] };
const FILE_FIELDS: Record<string, [Check, string]> = {
  ...REMOVED_FILE_FIELDS,
  body: [value => value === undefined || isText(value), 'a text'], readOnly: [isFlag, 'true or false'], enabled: [isFlag, 'true or false'],
};

/** `required`: the fields that have to be there. */
function checkFields(value: Record<string, unknown>, fields: Record<string, [Check, string]>, where: string, required: string[] = []): void {
  const unknown = Object.keys(value).find(field => !has(fields, field));
  if (unknown !== undefined) refuse(400, `The manager does not know the field ${unknown}${where}`);
  for (const [field, [ok, what]] of Object.entries(fields)) {
    if (!has(value, field) && !required.includes(field)) continue;
    if (!has(value, field) || !ok(value[field])) refuse(400, `The field ${field}${where} has to be ${what}`);
  }
}

export function readChanges(given: unknown): BotChanges {
  if (!isObject(given)) refuse(400, 'The changes have to be one JSON object');
  checkFields(given, FIELDS, '');
  for (const file of (given.files as Array<Record<string, unknown>> | undefined) ?? []) checkFields(file, FILE_FIELDS, ' of an entry in files', ['path', 'was']);
  for (const file of (given.removedFiles as Array<Record<string, unknown>> | undefined) ?? []) checkFields(file, REMOVED_FILE_FIELDS, ' of an entry in removedFiles', ['path', 'was']);
  const changes = given as BotChanges;
  // The files store keeps a path without the blanks around it.
  const trimmed = <T extends { path: string }>(files: T[] | undefined) => files?.map(f => ({ ...f, path: f.path.trim() }));
  return { ...changes, ...(changes.files ? { files: trimmed(changes.files) } : {}), ...(changes.removedFiles ? { removedFiles: trimmed(changes.removedFiles) } : {}) };
}

// ─── The checks ───

const cantSave = (name: string, why: string): string => `The setting ${name || 'without a name'} can't be saved: ${why}.`;

/** Why no setting can have this name; null when one can. */
export function nameFault(name: string, sourceUrl: string | null): string | null {
  if (name === '') return cantSave(name, 'it needs a name');
  if (name.includes('=')) return cantSave(name, 'a name has no = in it');
  if (/[\s\0]/.test(name)) return cantSave(name, 'a name has no space, line end or NUL character in it');
  if (managerEnvKeys(sourceUrl).has(name)) return cantSave(name, 'only the manager writes it');
  return name === '__proto__' ? cantSave(name, 'the env store cannot hold this name') : null;
}

function checkNames({ settings = {}, removed = [] }: BotChanges, sourceUrl: string | null): void {
  for (const name of [...Object.keys(settings), ...removed]) {
    const fault = nameFault(name, sourceUrl);
    if (fault) refuse(400, fault);
  }
  const both = removed.find(name => has(settings, name));
  if (both !== undefined) refuse(400, cantSave(both, 'the request changes it and removes it'));
}

/** Why settings can't be kept as secrets. `saved`: the stored settings that read; `lost`: those that do not; `chosen`: the chosen ones, for which nothing changes. */
export function secretProblems({ settings = {}, removed = [], secrets = [] }: BotChanges, sourceUrl: string | null, { saved = {}, lost = [], chosen = [] }: { saved?: Record<string, string>; lost?: string[]; chosen?: string[] } = {}): Problem[] {
  const why = (name: string): string | null => {
    if (removed.includes(name)) return 'the request removes it';
    if (chosen.includes(name)) return null;
    if (recordEnvKeys(sourceUrl).includes(name)) return 'the manager itself has to read it';
    if (has(settings, name)) return null;
    if (lost.includes(name)) return "its saved value can't be read. Enter it again";
    return has(saved, name) ? null : 'it has no value here and none is saved';
  };
  return [...new Set(secrets)].flatMap((name) => {
    const fault = nameFault(name, sourceUrl);
    const no = fault ? null : why(name);
    const text = fault ?? (no && `${name} can't be kept as a secret: ${no}.`);
    return text ? [{ key: name, text }] : [];
  });
}

/** Half of a character of two UTF-16 units, which UTF-8 cannot hold: the stored text would be another one. */
const HALF = /\p{Surrogate}/u;

/** The values that no store can hold as they are. */
export function unfitValues(settings: Record<string, string>): Problem[] {
  return Object.entries(settings).flatMap(([key, value]) => (value.includes('\0') ? [{ key, text: `${key} has a NUL character in its value.` }]
    : HALF.test(value) ? [{ key, text: `${key} has half of a character in its value.` }] : []));
}

/** The settings files whose text no store can hold as it is. */
export function unfitFiles(files: Array<{ path: string; body?: string }>): Problem[] {
  return files.filter(f => f.body !== undefined && HALF.test(f.body)).map(f => ({ key: f.path, text: `The text of the settings file ${f.path} has half of a character in it.` }));
}

/** The settings files that come with an empty text while their stored one does not decrypt: the program shows such a text as empty. */
export function emptyForLost(files: Array<{ path: string; body?: string }>, unreadable: string[]): Problem[] {
  return files.filter(f => f.body === '' && unreadable.includes(f.path))
    .map(f => ({ key: f.path, text: `The stored text of the settings file ${f.path} cannot be read, so an empty text does not replace it. Send its text again, or remove the file.` }));
}

function checkValues({ settings = {}, files = [] }: BotChanges, sourceUrl: string | null): void {
  const unfit = unfitValues(settings);
  const wrong = valueProblems(findAppCapabilities(sourceUrl)?.wizardFields ?? [], settings).filter(p => !unfit.some(n => n.key === p.key));
  const problems = [...unfit, ...wrong, ...unfitFiles(files)];
  if (problems.length > 0) refuse(400, problems.map(p => p.text).join(' '), problems);
}

/** Answers the names of the request that become chosen secrets. */
function checkStores(bot: InstanceConfig, changes: BotChanges, sourceUrl: string | null): string[] {
  const { settings = {}, secrets = [], files = [], removedFiles = [] } = changes;
  const { vars, undecryptable: lost, corrupt, chosen } = envManager.getEnvVarsWithStatus(bot.id);
  if (corrupt) refuse(409, `T${envManager.storeBrokenDiagnosis(bot.id)!.slice(1)}`);
  const problems = secretProblems(changes, sourceUrl, { saved: { ...onlyOnRecord({ instance: bot }), ...vars }, lost, chosen });
  if (problems.length > 0) refuse(400, problems.map(p => p.text).join(' '), problems);
  const fresh = envManager.newlyChosen(secrets, chosen);
  const problem = envManager.secretKeyProblem();
  const secret = files.length > 0 || removedFiles.length > 0 || fresh.length > 0 || Object.entries(settings).some(([key, value]) => envManager.isSensitive(key, value, chosen));
  if (problem && secret) refuse(409, new envManager.SecretKeyUnavailableError(problem).message);
  return fresh;
}

/** `fresh`: the names that become chosen secrets, which is a change of a held setting like any other. */
function checkOpenOperations(botId: string, { settings, removed = [], files, removedFiles, source }: BotChanges, fresh: string[]): void {
  if (settings || removed.length > 0 || fresh.length > 0) refuseWith(containerManager.migrateEnvRefusal(botId, { vars: settings, removed: [...removed, ...fresh] }));
  if (files?.length || removedFiles?.length) refuseWith(containerManager.migrateRefusal(botId, 'files') ?? containerManager.keptOpRefusal(botId, 'files'));
  if (source !== undefined) refuseWith(containerManager.migrateRefusal(botId, 'setup') ?? containerManager.keptOpRefusal(botId, 'setup'));
}

function checkFiles({ files = [], removedFiles = [] }: BotChanges, stores: BotStores): void {
  const seen = new Set<string>();
  for (const { path: p } of [...files, ...removedFiles]) {
    if (!p.startsWith('/')) refuse(400, `The path of the settings file ${p} has to begin with /`);
    if (seen.has(p)) refuse(400, `The settings file ${p} stands in the request more than once`);
    seen.add(p);
  }
  if (seen.size === 0) return;
  if (!stores.filesRead) refuse(409, 'The store of the settings files cannot be read (a copy of the damaged file is kept beside it as configFiles.json.corrupt-<time> when it could be read); repair or replace configFiles.json first');
  const stored = new Map(stores.files.map(f => [f.path, configFileManager.textHash(f.body)]));
  // A save that was stored in part is sent again as it was, so a file that is as the request wants it passes.
  const stands = (p: string, body?: string) => body !== undefined && !stores.unreadable.includes(p) && stored.get(p) === configFileManager.textHash(body);
  const elsewhere = [...files.filter(f => !stands(f.path, f.body)), ...removedFiles.filter(f => stored.has(f.path))].find(f => f.was !== (stored.get(f.path) ?? null));
  if (elsewhere) refuse(409, `The settings file ${elsewhere.path} was changed elsewhere since you opened it`);
  const lost = emptyForLost(files, stores.unreadable);
  if (lost.length > 0) refuse(400, lost.map(p => p.text).join(' '), lost);
  const empty = files.find(f => f.body === undefined && !stored.has(f.path));
  if (empty) refuse(400, `The settings file ${empty.path} is not stored yet, so it needs a text`);
}

function checkSource(source: string, bot: InstanceConfig): void {
  if (bot.sourceType === 'docker-image') refuse(409, new containerManager.ReadyImageSourceError().message);
  const fault = sourceManager.sourceRegistryFault();
  if (fault) refuse(409, fault);
  const found = sourceManager.getSource(source);
  if (!found) refuse(409, 'The source is not in the source list');
  if (found.sourceType === 'docker-image') refuse(409, 'The source is a ready image, and this bot is built from a git repository');
}

function checkDevSite(choice: NonNullable<BotChanges['devSite']>, after: BotStores, modeOf: () => DeploymentMode): void {
  const spec = after.instance.sourceType === 'docker-image' ? undefined : findAppCapabilities(after.instance.sourceUrl)?.devSite;
  if (!spec) refuse(400, 'This bot has no dev site');
  if (choice !== 'on') return;
  const place = devSitePlace(modeOf());
  if (place === 'casaos') refuse(409, 'The dev site cannot be turned on: the manager serves no dev site on CasaOS');
  if (place === 'no-web-pages') refuse(409, `The dev site cannot be turned on: ${NO_WEB_PAGES}`);
  const missing = devSiteMissing(spec, { ...after.instance.envVars, ...after.vars });
  if (missing.length > 0) refuse(409, `The dev site also needs ${listOf(missing)}`);
}

// ─── The stores afterwards ───

/**
 * The settings of the request that these stores do not have as it wants them. `typed`: the new values. `secrets`: the
 * names that become chosen. `set`: what is written, the new values and each value that becomes a secret.
 */
function changedSettings({ settings = {}, removed = [], secrets: names = [] }: BotChanges, stores: BotStores): { typed: Record<string, string>; secrets: string[]; set: Record<string, string>; removed: string[] } {
  const { instance, vars, lost } = stores;
  const record = instance.envVars ?? {};
  const secrets = envManager.newlyChosen(names, stores.chosen);
  const chosen = [...stores.chosen, ...secrets];
  const storeOnly = containerManager.storeOnlyKey(stores);
  const held = [...containerManager.migrateEnvUnchanged(instance.id, settings), ...containerManager.heldEnvKeys(instance).filter(key => settings[key] === vars[key])];
  const differs = ([key, value]: [string, string]) => !held.includes(key)
    && (vars[key] !== value || (key !== storeOnly && !envManager.isSensitive(key, value, chosen) && record[key] !== value));
  const typed = Object.fromEntries(Object.entries(settings).filter(differs));
  const values: Record<string, string> = { ...onlyOnRecord(stores), ...vars, ...settings };
  return {
    typed, secrets,
    set: { ...typed, ...Object.fromEntries(secrets.map(key => [key, values[key]])) },
    removed: [...new Set(removed)].filter(key => has(vars, key) || lost.includes(key) || has(record, key)),
  };
}

/** What the request sends of its files, each without a stored hash of the repository's own text with that of `source`, the bot's source after the save. */
const sentFiles = ({ files = [] }: BotChanges, source: InstanceConfig, stores: BotStores): configFileManager.ConfigFileChange[] =>
  withDefaultHashes(files.map(({ was: _was, ...change }): configFileManager.ConfigFileChange => change), source.sourceType === 'docker-image' ? null : source.sourceId, stores.files);

function filesAfter(changes: BotChanges, stores: BotStores, source: InstanceConfig): Pick<BotStores, 'files' | 'unreadable' | 'hasFilesStore'> {
  const { files = [], removedFiles = [] } = changes;
  if (files.length === 0 && removedFiles.length === 0) return stores;
  const stored = new Map(stores.files.map(f => [f.path, f]));
  for (const { path: p } of removedFiles) stored.delete(p);
  for (const change of sentFiles(changes, source, stores)) stored.set(change.path, { ...(stored.get(change.path) ?? { body: '' }), ...change });
  const rewritten = files.filter(f => f.body !== undefined).map(f => f.path);
  return { files: [...stored.values()], unreadable: stores.unreadable.filter(p => stored.has(p) && !rewritten.includes(p)), hasFilesStore: true };
}

/** The settings that the record alone has because the bot has no env store: no save took them away, so the next one gives them to the new store. */
export const onlyOnRecord = ({ instance }: Pick<BotStores, 'instance'>): Record<string, string> => (envManager.hasEnvStore(instance.id) ? {} : { ...instance.envVars });

/**
 * The stores as a save of these changes leaves them, a setting that stood apart brought in line with the env store; one that
 * an open migration holds stays as it is. `settings`: a value changes. `secrets`: the names that become chosen.
 */
export function storesAfter(changes: BotChanges, stores: BotStores): { after: BotStores; settings: boolean; secrets: string[] } {
  const { typed, secrets, set, removed } = changedSettings(changes, stores);
  const chosen = [...stores.chosen.filter(key => !removed.includes(key)), ...secrets];
  const vars = Object.fromEntries(Object.entries({ ...onlyOnRecord(stores), ...stores.vars, ...set }).filter(([key]) => !removed.includes(key)));
  const storeOnly = containerManager.storeOnlyKey(stores);
  const instance: InstanceConfig = { ...stores.instance };
  const lost = stores.lost.filter(key => !has(set, key) && !removed.includes(key));
  const left = [...lost, ...containerManager.heldEnvKeys(stores.instance).filter(key => !has(set, key) && !removed.includes(key))];
  instance.envVars = {
    ...Object.fromEntries(Object.entries(stores.instance.envVars ?? {}).filter(([key]) => left.includes(key))),
    ...Object.fromEntries(Object.entries(vars).filter(([key, value]) => !left.includes(key) && !envManager.isSensitive(key, value, chosen) && (key !== storeOnly || has(set, key)))),
  };
  if (changes.webAuth) instance.webAuth = changes.webAuth;
  if (changes.devSite === 'on') delete instance.devSiteChoice;
  else if (changes.devSite) instance.devSiteChoice = changes.devSite;
  if (changes.source !== undefined && changes.source !== instance.sourceId) {
    instance.sourceId = changes.source;
    instance.sourceUrl = sourceManager.getSource(changes.source)?.url ?? null;
    instance.lastBuiltCommit = null;
  }
  return { after: { ...stores, ...filesAfter(changes, stores, instance), instance, vars, lost, chosen }, settings: Object.keys(typed).length > 0 || removed.length > 0, secrets };
}

const filesOn = ({ files }: BotStores) => files.filter(f => f.enabled !== false);
/** The settings files that are on and whose stored text no longer decrypts. While there is one, no start and no build delivers any file. */
export const filesLost = (stores: BotStores): string[] => filesOn(stores).map(f => f.path).filter(p => stores.unreadable.includes(p));
export const lostFilesText = (name: string, lost: string[]): string =>
  `The stored text of ${listOf(lost)} no longer decrypts. Until every such file has its text again, is turned off or is removed, a start leaves out all settings files of ${name} and a build fails.`;
const filesPrint = (stores: BotStores): string | null => (stores.filesRead && filesLost(stores).length === 0 ? configFileManager.fingerprintOf(filesOn(stores)) : null);
/** Whether a save changes what the files that are on hold while one of them does not decrypt: nothing can be compared then, and the running app does not have the change. */
const lostFilesChange = (stores: BotStores, after: BotStores): boolean => {
  const texts = (of: BotStores) => JSON.stringify(filesOn(of).map(f => [f.path, f.body]).sort());
  return filesLost(after).length > 0 && texts(stores) !== texts(after);
};
const filesText = ({ files }: BotStores): string => JSON.stringify(files.map(f => [f.path, f.body, f.readOnly ?? null, f.enabled !== false]).sort());

function afterFacts(changes: BotChanges, stores: BotStores, after: BotStores, settings: boolean, app: string | null, mode: DeploymentMode): AfterFacts {
  const facts = containerManager.buildFactsOf(after, mode);
  const reasons = buildReasons(facts);
  const newSource = after.instance.sourceId !== stores.instance.sourceId;
  // Without a record of the last build nothing compares the sources, and the request itself says that this one is new.
  if (newSource && reasons.includes('unbuilt') && !reasons.includes('source')) reasons.splice(reasons.indexOf('unbuilt'), 0, 'source');
  const { instance: was } = stores;
  const { instance: now } = after;
  return {
    changed: settings || newSource || (was.webAuth ?? 'auto') !== (now.webAuth ?? 'auto') || (was.devSiteChoice ?? null) !== (now.devSiteChoice ?? null) || filesText(stores) !== filesText(after),
    settings, reasons,
    files: containerManager.filesWait(now, app, filesPrint(after)) || (app !== null && lostFilesChange(stores, after)),
    siteGoes: siteGoes(facts),
    siteOn: changes.devSite === 'on',
    accept: changes.accept ?? [],
  };
}

// ─── What a save would need ───

/** What docker and the deployment mode answered while the changes were judged. */
export interface Answers { mode?: DeploymentMode; docker?: DockerFacts | 'silent'; version?: VersionInPlace | null }
/** Thrown for an answer that is not there yet. */
class Unanswered extends Error {
  constructor(readonly ask: () => Promise<Answers>) { super('an answer is missing'); }
}

/** The changes against one reading of the stores. `secrets`: the names that become chosen. `begins`: a save of them is a work; `marks`: it sets "Not applied", which the start of the same work clears. */
export interface Judged { changes: BotChanges; stores: BotStores; after: BotStores; secrets: string[]; facts: NeedFacts; needs: SaveNeeds; begins: boolean; marks: boolean }

/** Every check of a save, without a pause. `own`: the chain of the save itself, which holds the bot's lock. */
function judge(botId: string, changes: BotChanges, answers: Answers, own?: string): Judged {
  const refuseAs = (status: number, error: string): never => { throw new RefusedChanges({ status, body: { success: false, error } }); };
  if (!own && containerManager.isShuttingDown()) refuseAs(503, containerManager.SHUTDOWN_REFUSAL);
  const bot = containerManager.getBot(botId);
  if (!bot) {
    const { status, error } = containerManager.noBot();
    return refuseAs(status, error);
  }
  const op = own ? null : containerManager.isBotBusy(botId);
  if (op) refuse(409, beingWorkedOn(bot.displayName, op));
  const open = chainRefusal(bot, own);
  if (open) refuse(409, open);
  const modeOf = (): DeploymentMode => {
    if (!answers.mode) throw new Unanswered(async () => ({ mode: await getDeploymentMode() }));
    return answers.mode;
  };
  const sourceUrl = (changes.source !== undefined && sourceManager.getSource(changes.source)?.url) || bot.sourceUrl;
  checkNames(changes, sourceUrl);
  checkValues(changes, sourceUrl);
  checkOpenOperations(botId, changes, checkStores(bot, changes, sourceUrl));
  const stores = containerManager.storesOf(botId)!;
  checkFiles(changes, stores);
  if (changes.source !== undefined) checkSource(changes.source, bot);
  const { after, settings, secrets } = storesAfter(changes, stores);
  if (changes.devSite) checkDevSite(changes.devSite, after, modeOf);

  const silent = (): never => refuse(503, "Docker did not answer, so the manager can't tell how to use the changes");
  const { docker, version } = answers;
  if (!docker) throw new Unanswered(async () => ({ docker: await containerManager.dockerFactsOf(bot) }));
  if (docker === 'silent') return silent();
  const facts = containerManager.needFactsOf(stores, docker, modeOf());
  const now = afterFacts(changes, stores, after, settings, facts.app, modeOf());
  // The container has the value already, so the choice alone is stored and waits for no start.
  const forTheBot = now.changed || facts.apart;
  if (secrets.length > 0) now.changed = true;
  const plan = planOf(facts, now);
  const lost = filesLost(after);
  // The start of a bot that was never built builds it.
  const builds = plan.need === 'build' || (plan.need !== 'none' && !facts.deployed);
  if (builds && lost.length > 0) refuse(409, `${facts.name} has to be built ${facts.deployed ? 'again ' : ''}for these changes, and the stored text of ${listOf(lost)} no longer decrypts. Such a build fails until every such file has its text again, is turned off or is removed`);
  if (plan.asksVersion && version === undefined) throw new Unanswered(async () => ({ version: await containerManager.versionToKeep(after.instance) }));
  if (plan.asksVersion && version === null) return silent();

  if (plan.need !== 'none' && plan.starts) refuseWith(containerManager.startPreflightRefusal(botId));
  if (builds) {
    refuseWith(containerManager.buildPreflightRefusal(botId));
    const noSource = containerManager.sourceRefusal(after.instance);
    if (noSource) refuse(409, sourceManager.sourceRegistryFault() ?? noSource.error);
    const mode = containerManager.modeMismatchIn(bot, modeOf());
    if (mode) refuse(409, mode);
  }
  const needs = needsOf(facts, now, version ?? undefined);
  const stored = now.changed || facts.apart;
  const underOff = facts.app !== null && facts.state === 'off';
  if (lost.length > 0 && (needs.need !== 'none' || (now.changed && (facts.app === null || underOff)))) needs.text += ` ${lostFilesText(facts.name, lost)}`;
  return {
    changes, stores, after, secrets, facts, needs,
    begins: stored || needs.need !== 'none' || needs.waits,
    marks: (needs.starts && needs.need !== 'none') || (underOff && forTheBot),
  };
}

/** Judges the changes and hands them to `act` in the same turn, after every answer that the judging needs has come. */
export async function inTurn<T>(botId: string, changes: BotChanges, answers: Answers, own: string | undefined, act: (judged: Judged) => T | Promise<T>): Promise<T> {
  for (;;) {
    let judged: Judged;
    try {
      judged = judge(botId, changes, answers, own);
    } catch (err) {
      if (!(err instanceof Unanswered)) throw err;
      Object.assign(answers, await err.ask());
      continue;
    }
    return act(judged);
  }
}

/** A question that the request does not answer refuses the save. */
export function refuseUnasked({ needs: { asks } }: Judged): void {
  if (asks.length > 0) throw new RefusedChanges({ status: 409, body: { success: false, asks, error: `${asks.map(a => a.text).join(' ')} ${NOTHING_SAVED}` } });
}

/** What a save of these changes would need, or why it would be refused, by the checks of the save itself. Nothing is stored or changed. */
export async function checkChanges(botId: string, given: unknown): Promise<{ status: number; body: { success: true } & SaveNeeds } | Refusal> {
  try {
    // The mark names the work of a save, and a check has none.
    const sent = isObject(given) ? { ...given } : given;
    if (isObject(sent)) delete sent.request;
    return await inTurn(botId, readChanges(sent), {}, undefined, ({ needs }) => ({ status: 200, body: { success: true as const, ...needs } }));
  } catch (err) {
    if (err instanceof RefusedChanges) return err.refusal;
    throw err;
  }
}

// ─── What a save stores ───

/**
 * The values of a request that no text may show: secrets, passwords inside addresses, the texts of files and the stored
 * value of a setting that becomes a secret without a new one. A plain value can be an ordinary word. `after`: the settings
 * as the save leaves them.
 */
export function secretsOf({ settings = {}, secrets = [], files = [] }: BotChanges, after: Pick<BotStores, 'vars' | 'chosen'>): string[] {
  const values = Object.entries(settings).flatMap(([key, value]) => [envManager.isSensitive(key, value, after.chosen) ? value : null, urlPassword(value)]);
  return [...values, ...secrets.map(key => after.vars[key]), ...files.map(f => f.body)].filter((text): text is string => !!text);
}

const RECORD_FIELDS = ['envVars', 'webAuth', 'devSiteChoice', 'sourceId', 'sourceUrl', 'lastBuiltCommit'] as const;

/** What each store gets. */
export function toStore({ changes, stores, after, marks }: Pick<Judged, 'changes' | 'stores' | 'after' | 'marks'>): ChangesToStore {
  const { set: sent, removed, secrets } = changedSettings(changes, stores);
  const set = { ...Object.fromEntries(Object.entries(onlyOnRecord(stores)).filter(([key]) => !removed.includes(key))), ...sent };
  const left = [...after.lost, ...containerManager.heldEnvKeys(stores.instance)];
  const recordAlone = Object.keys(stores.instance.envVars ?? {}).filter(key => !has(after.vars, key) && !left.includes(key));
  return {
    composeKeys: [...new Set([...removed, ...recordAlone])],
    ...(filesText(stores) === filesText(after) ? {} : { files: { changed: sentFiles(changes, after.instance, stores), removed: (changes.removedFiles ?? []).map(f => f.path) } }),
    ...(Object.keys(set).length > 0 || removed.length > 0 ? { env: { set, removed, secrets } } : {}),
    record: (inst) => {
      const from = after.instance;
      for (const field of RECORD_FIELDS) {
        if (from[field] === undefined) delete inst[field];
        else Object.assign(inst, { [field]: from[field] });
      }
    },
    mark: marks,
  };
}

/** The changes of a request by their names, as the answer of a save lists them; no value of a setting and no text of a file. `secrets`: the settings that the request makes secrets, absent when there is none. */
export interface NamedChanges { settings: string[]; removed: string[]; files: string[]; secrets?: string[]; webAuth?: BotChanges['webAuth']; devSite?: BotChanges['devSite']; source?: string }

/** `secrets`: only the names that become chosen, which Judged has. */
export function namesOf({ settings = {}, removed = [], secrets = [], files = [], removedFiles = [], webAuth, devSite, source }: BotChanges): NamedChanges {
  return {
    settings: Object.keys(settings), removed: [...new Set(removed)], files: [...files, ...removedFiles].map(f => f.path),
    ...(secrets.length > 0 ? { secrets } : {}), ...(webAuth ? { webAuth } : {}), ...(devSite ? { devSite } : {}), ...(source === undefined ? {} : { source }),
  };
}

/** The changes of the request that stand in these stores, and those that do not. A plain setting stands when the record has it too, since the bot gets that copy. */
function standing(changes: BotChanges, stores: BotStores): { saved: BotChanges; notSaved: BotChanges } {
  const { settings = {}, removed = [], secrets = [], files = [], removedFiles = [], webAuth, devSite, source } = changes;
  const { instance } = stores;
  const missing = changedSettings(changes, stores);
  const fileStands = ({ path: p, body, readOnly, enabled }: FileChange) => {
    const f = stores.files.find(stored => stored.path === p);
    return !!f && (body === undefined || (f.body === body && !stores.unreadable.includes(p))) && (readOnly === undefined || f.readOnly === readOnly) && (enabled === undefined || (f.enabled !== false) === enabled);
  };
  const siteChoice = instance.devSiteChoice ?? 'on';
  const part = (stands: boolean): BotChanges => ({
    settings: Object.fromEntries(Object.entries(settings).filter(([key]) => has(missing.typed, key) !== stands)),
    removed: removed.filter(key => missing.removed.includes(key) !== stands),
    secrets: secrets.filter(key => missing.secrets.includes(key) !== stands),
    files: files.filter(f => fileStands(f) === stands),
    removedFiles: removedFiles.filter(({ path: p }) => stores.files.some(f => f.path === p) !== stands),
    ...(webAuth && ((instance.webAuth ?? 'auto') === webAuth) === stands ? { webAuth } : {}),
    ...(devSite && (siteChoice === devSite) === stands ? { devSite } : {}),
    ...(source !== undefined && (instance.sourceId === source) === stands ? { source } : {}),
  });
  return { saved: part(true), notSaved: part(false) };
}

const told = ({ settings = {}, removed = [], secrets = [], files = [], removedFiles = [], webAuth, devSite, source }: BotChanges): string[] => [
  ...Object.keys(settings), ...secrets.map(key => `that ${key} is a secret`), ...removed.map(key => `the removal of ${key}`), ...files.map(f => f.path), ...removedFiles.map(f => `the removal of ${f.path}`),
  ...(webAuth ? ['who can open the web page'] : []), ...(devSite ? ['the choice for the dev site'] : []), ...(source === undefined ? [] : ['the source of the code']),
];

/** What a save says of which a store refused its write: from what each store has now. `saved` and `notSaved` are absent when every store is as before. */
export function refusedSave({ changes, stores, after, secrets }: Judged, { files, env, record, why = 'unknown error' }: StoreEnd): { error: string; saved?: NamedChanges; notSaved?: NamedChanges } {
  const reason = why.replace(/\.+$/, '');
  if (files === 'before' && env === 'before' && record === 'before') return { error: `Nothing was saved: ${reason}.` };
  const { files: texts, unreadable, hasFilesStore } = files === 'new' ? after : stores;
  const { vars, lost, chosen } = env === 'new' ? after : stores;
  const { saved, notSaved } = standing({ ...changes, secrets }, { ...stores, files: texts, unreadable, hasFilesStore, vars, lost, chosen, instance: record === 'new' ? after.instance : stores.instance });
  const names = { saved: namesOf(saved), notSaved: namesOf(notSaved) };
  const [yes, no] = [told(saved), told(notSaved)];
  if (no.length === 0) return { error: `Your changes are saved, but the save could not be finished: ${reason}. Save again.`, ...names };
  const onlyShown = env === 'new' ? [...names.notSaved.settings, ...names.notSaved.removed] : [];
  const earlier = onlyShown.length > 0 ? ` The settings show the change of ${listOf(onlyShown)} already, but ${stores.instance.displayName} still gets what it had before.` : '';
  const what = yes.length > 0 ? `Only a part of your changes is saved. Saved: ${listOf(yes)}. Not saved: ${listOf(no)}.` : `Your changes are not saved whole. Not saved: ${listOf(no)}.`;
  return { error: `${what}${earlier} The reason: ${reason}. Save again.`, ...names };
}

/** Brings the record in line with the env store after a save that was cut, as the next save would. Null when the env store does not read. */
export function inLine(botId: string, mark: boolean): ChangesToStore | null {
  const stores = containerManager.storesOf(botId);
  if (!stores?.envRead) return null;
  const { after } = storesAfter({}, stores);
  return toStore({ changes: {}, stores, after, marks: mark });
}
