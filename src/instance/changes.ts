/**
 * The changes of a bot that one request carries: its shape, the checks before anything is stored, and the stores as they
 * would be afterwards. No text of an answer quotes a value.
 */
import { getDeploymentMode } from '../casaos/detector';
import { findAppCapabilities, managerEnvKeys } from '../config/appCapabilities';
import * as configFileManager from '../config/configFileManager';
import * as containerManager from '../docker/containerManager';
import type { BotStores } from '../docker/containerManager';
import { repoConfigDefaults, valueProblems } from '../env/envList';
import * as envManager from '../env/manager';
import * as sourceManager from '../source/sourceManager';
import type { DeploymentMode, InstanceConfig } from '../types';
import { beingWorkedOn, chainRefusal } from './chain';
import { AfterFacts, buildReasons, needsOf, planOf, SaveNeeds, SaveQuestion, siteGoes } from './changeNeeds';
import { devSiteMissing, devSitePlace, NO_WEB_PAGES } from './devSite';

/** `was`: the hash of the stored text that the form showed (storedHash of GET /:id/config), null for a file that is not stored. A file without `body` keeps its text. */
export interface FileChange { path: string; body?: string; readOnly?: boolean; enabled?: boolean; was: string | null }

export interface BotChanges {
  settings?: Record<string, string>;
  removed?: string[];
  files?: FileChange[];
  removedFiles?: Array<{ path: string; was: string | null }>;
  webAuth?: 'auto' | 'managed' | 'public';
  /** on: the stored choice goes away; none: this bot needs no dev site. */
  devSite?: 'on' | 'off' | 'none';
  /** The id of a source in the list. */
  source?: string;
  /** The questions the person said yes to. */
  accept?: SaveQuestion[];
}

/** The body of a request with these changes is over 2 MB, or cut or damaged. */
export const CHANGES_BODY = {
  tooLarge: 'The changes are too large to send at once: more than 2 MB. Nothing was saved.',
  damaged: 'The changes arrived damaged, so they could not be read. Send them again. Nothing was saved.',
};

const NOTHING_SAVED = 'Nothing was saved.';

export interface Refusal { status: number; body: { success: false; error: string; problems?: Array<{ key: string; text: string }> } }
class RefusedChanges extends Error {
  constructor(readonly refusal: Refusal) { super(refusal.body.error); }
}

/** Refuses with this text; a text of another route that ends with "nothing was changed" keeps its ending. */
function refuse(status: number, text: string, problems?: Array<{ key: string; text: string }>): never {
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

const FIELDS: Record<keyof BotChanges, [Check, string]> = {
  settings: [value => isObject(value) && Object.values(value).every(isText), 'names with a text each'],
  removed: [listWith(isText), 'a list of names'],
  files: [listWith(isObject), 'a list of files'],
  removedFiles: [listWith(isObject), 'a list of files, each with path and was'],
  webAuth: [oneOf('auto', 'managed', 'public'), 'auto, managed or public'],
  devSite: [oneOf('on', 'off', 'none'), 'on, off or none'],
  source: [isText, 'the id of a source'],
  accept: [listWith(oneOf('version', 'unsaved')), 'a list of version and unsaved'],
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

function readChanges(given: unknown): BotChanges {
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

function checkNames({ settings = {}, removed = [] }: BotChanges, sourceUrl: string | null): void {
  const managers = managerEnvKeys(sourceUrl);
  const no = (name: string, why: string) => refuse(400, `The setting ${name || 'without a name'} can't be saved: ${why}`);
  for (const name of [...Object.keys(settings), ...removed]) {
    if (name === '') no(name, 'it needs a name');
    if (name.includes('=')) no(name, 'a name has no = in it');
    if (/[\s\0]/.test(name)) no(name, 'a name has no space, line end or NUL character in it');
    if (managers.has(name)) no(name, 'only the manager writes it');
  }
  const both = removed.find(name => has(settings, name));
  if (both !== undefined) no(both, 'the request changes it and removes it');
}

function checkValues(settings: Record<string, string>, sourceUrl: string | null): void {
  const withNul = Object.keys(settings).filter(key => settings[key].includes('\0')).map(key => ({ key, text: `${key} has a NUL character in its value.` }));
  const wrong = valueProblems(findAppCapabilities(sourceUrl)?.wizardFields ?? [], settings).filter(p => !withNul.some(n => n.key === p.key));
  const problems = [...withNul, ...wrong];
  if (problems.length > 0) refuse(400, problems.map(p => p.text).join(' '), problems);
}

function checkStores(botId: string, { settings = {}, files = [], removedFiles = [] }: BotChanges): void {
  if (envManager.getEnvVarsWithStatus(botId).corrupt) refuse(409, `T${envManager.storeBrokenDiagnosis(botId)!.slice(1)}`);
  const problem = envManager.secretKeyProblem();
  const secret = files.length > 0 || removedFiles.length > 0 || Object.entries(settings).some(([key, value]) => envManager.isSensitive(key, value));
  if (problem && secret) refuse(409, new envManager.SecretKeyUnavailableError(problem).message);
}

function checkOpenOperations(botId: string, { settings, removed, files, removedFiles, source }: BotChanges): void {
  if (settings || removed) refuseWith(containerManager.migrateEnvRefusal(botId, { vars: settings, removed }));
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
  for (const file of [...files, ...removedFiles]) if (file.was !== (stored.get(file.path) ?? null)) refuse(409, `The settings file ${file.path} was changed elsewhere since you opened it`);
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

async function checkDevSite(choice: NonNullable<BotChanges['devSite']>, after: BotStores): Promise<void> {
  const spec = after.instance.sourceType === 'docker-image' ? undefined : findAppCapabilities(after.instance.sourceUrl)?.devSite;
  if (!spec) refuse(400, 'This bot has no dev site');
  if (choice !== 'on') return;
  const place = devSitePlace(await getDeploymentMode());
  if (place === 'casaos') refuse(409, 'The dev site cannot be turned on: the manager serves no dev site on CasaOS');
  if (place === 'no-web-pages') refuse(409, `The dev site cannot be turned on: ${NO_WEB_PAGES}`);
  const missing = devSiteMissing(spec, { ...after.instance.envVars, ...after.vars });
  if (missing.length > 0) refuse(409, `The dev site also needs ${listOf(missing)}`);
}

// ─── The stores afterwards ───

function changedSettings({ settings = {}, removed = [] }: BotChanges, { instance, vars }: BotStores): { set: Record<string, string>; removed: string[] } {
  const record = instance.envVars ?? {};
  const storeOnly = containerManager.storeOnlyKey(instance);
  const held = containerManager.migrateEnvUnchanged(instance.id, settings);
  const differs = ([key, value]: [string, string]) => !held.includes(key)
    && (vars[key] !== value || (key !== storeOnly && !envManager.isSensitive(key, value) && record[key] !== value));
  const stored = envManager.getEnvVarsWithStatus(instance.id).undecryptable;
  return {
    set: Object.fromEntries(Object.entries(settings).filter(differs)),
    removed: [...new Set(removed)].filter(key => has(vars, key) || stored.includes(key) || has(record, key)),
  };
}

function filesAfter({ files = [], removedFiles = [] }: BotChanges, stores: BotStores): Pick<BotStores, 'files' | 'unreadable' | 'hasFilesStore'> {
  if (files.length === 0 && removedFiles.length === 0) return stores;
  const { instance } = stores;
  const stored = new Map(stores.files.map(f => [f.path, f]));
  const added = files.some(f => !stored.has(f.path)) && instance.sourceType !== 'docker-image' && instance.sourceId
    ? repoConfigDefaults(sourceManager.getSourceRepoPath(instance.sourceId), sourceManager.getSource(instance.sourceId)?.url)
    : new Map<string, string>();
  for (const { path: p } of removedFiles) stored.delete(p);
  for (const { was: _was, ...change } of files) {
    const known = stored.get(change.path);
    stored.set(change.path, { ...(known ?? { body: '', defaultHash: added.get(change.path) }), ...change });
  }
  const rewritten = files.filter(f => f.body !== undefined).map(f => f.path);
  return { files: [...stored.values()], unreadable: stores.unreadable.filter(p => stored.has(p) && !rewritten.includes(p)), hasFilesStore: true };
}

/** The stores as a save of these changes leaves them, a setting that stood apart brought in line with the env store. */
function storesAfter(changes: BotChanges, stores: BotStores): { after: BotStores; settings: boolean } {
  const { set, removed } = changedSettings(changes, stores);
  const vars = Object.fromEntries(Object.entries({ ...stores.vars, ...set }).filter(([key]) => !removed.includes(key)));
  const storeOnly = containerManager.storeOnlyKey(stores.instance);
  const instance: InstanceConfig = { ...stores.instance };
  const lost = stores.lost.filter(key => !has(set, key) && !removed.includes(key));
  instance.envVars = {
    ...Object.fromEntries(Object.entries(stores.instance.envVars ?? {}).filter(([key]) => lost.includes(key))),
    ...Object.fromEntries(Object.entries(vars).filter(([key, value]) => !envManager.isSensitive(key, value) && (key !== storeOnly || has(set, key)))),
  };
  if (changes.webAuth) instance.webAuth = changes.webAuth;
  if (changes.devSite === 'on') delete instance.devSiteChoice;
  else if (changes.devSite) instance.devSiteChoice = changes.devSite;
  if (changes.source !== undefined && changes.source !== instance.sourceId) {
    instance.sourceId = changes.source;
    instance.sourceUrl = sourceManager.getSource(changes.source)?.url ?? null;
  }
  return { after: { ...stores, ...filesAfter(changes, stores), instance, vars, lost }, settings: Object.keys(set).length > 0 || removed.length > 0 };
}

const filesPrint = ({ files, unreadable, filesRead }: BotStores): string | null => {
  const on = files.filter(f => f.enabled !== false);
  return filesRead && !on.some(f => unreadable.includes(f.path)) ? configFileManager.fingerprintOf(on) : null;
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
    files: containerManager.filesWait(now, app, filesPrint(after)),
    siteGoes: siteGoes(facts),
    siteOn: changes.devSite === 'on',
    accept: changes.accept ?? [],
  };
}

// ─── What a save would need ───

async function neededBy(botId: string, given: unknown): Promise<SaveNeeds> {
  const changes = readChanges(given);
  const bot = containerManager.getBot(botId);
  if (!bot) {
    const { status, error } = containerManager.noBot();
    throw new RefusedChanges({ status, body: { success: false, error } });
  }
  const op = containerManager.isBotBusy(botId);
  if (op) refuse(409, beingWorkedOn(bot.displayName, op));
  const open = chainRefusal(bot);
  if (open) refuse(409, open);
  const sourceUrl = (changes.source !== undefined && sourceManager.getSource(changes.source)?.url) || bot.sourceUrl;
  checkNames(changes, sourceUrl);
  checkValues(changes.settings ?? {}, sourceUrl);
  checkStores(botId, changes);
  checkOpenOperations(botId, changes);
  const stores = containerManager.storesOf(botId)!;
  checkFiles(changes, stores);
  if (changes.source !== undefined) checkSource(changes.source, bot);
  const { after, settings } = storesAfter(changes, stores);
  if (changes.devSite) await checkDevSite(changes.devSite, after);

  const silent = (): never => refuse(503, "Docker did not answer, so the manager can't tell how to use the changes");
  const facts = await containerManager.deployedFacts(stores);
  if (facts === 'silent') return silent();
  const now = afterFacts(changes, stores, after, settings, facts.app, await getDeploymentMode());
  const plan = planOf(facts, now);
  const version = plan.asksVersion ? await containerManager.versionToKeep(after.instance) : undefined;
  if (version === null) return silent();

  if (plan.need !== 'none' && plan.starts) refuseWith(containerManager.startPreflightRefusal(botId));
  // The start of a bot that was never built builds it.
  if (plan.need === 'build' || (plan.need !== 'none' && !facts.deployed)) {
    refuseWith(containerManager.buildPreflightRefusal(botId));
    const noSource = containerManager.sourceRefusal(after.instance);
    if (noSource) refuse(409, sourceManager.sourceRegistryFault() ?? noSource.error);
    const mode = await containerManager.modeMismatchRefusal(bot);
    if (mode) refuse(409, mode);
  }
  return needsOf(facts, now, version);
}

/** What a save of these changes would need, or why it would be refused, by the checks of the save itself. Nothing is stored or changed. */
export async function checkChanges(botId: string, given: unknown): Promise<{ status: number; body: { success: true } & SaveNeeds } | Refusal> {
  try {
    return { status: 200, body: { success: true, ...await neededBy(botId, given) } };
  } catch (err) {
    if (err instanceof RefusedChanges) return err.refusal;
    throw err;
  }
}
