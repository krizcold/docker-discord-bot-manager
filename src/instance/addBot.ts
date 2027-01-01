/**
 * Add a bot as one operation: a form is checked, one turn stores it whole as a new bot with an open chain, and the chain
 * builds the bot, starts it and waits for "online", also after a restart of the manager. While that has not ended well the
 * same form can be sent again, changed or not, and Try again goes on with what is stored. Its rule is set when this module loads.
 */
import { v4 as uuidv4, validate as isUuid } from 'uuid';
import { logCollectors } from '../build/logCollector';
import { getDeploymentMode } from '../casaos/detector';
import { CompanionDbSpec, findAppCapabilities } from '../config/appCapabilities';
import * as configFileManager from '../config/configFileManager';
import { ModuleRepoEntry, readFirstRepos, repoKey } from '../config/moduleRepos';
import * as containerManager from '../docker/containerManager';
import type { LaneResult } from '../docker/containerManager';
import * as dockerClient from '../docker/dockerClient';
import { cloneEnded, formProblems, formRows, hiddenRows, repoComposeEnv, withDefaultHashes, WizardEnvVar } from '../env/envList';
import * as envManager from '../env/manager';
import { isUsableName } from '../naming';
import * as sourceManager from '../source/sourceManager';
import type { AddingRecord, ChainRecord, DeploymentMode, InstanceConfig, SourceMeta, WorkOutcome } from '../types';
import { beingWorkedOn, chainOpenText, chainRules, workedSince } from './chain';
import { anotherVersion, appOf, doubtOf, reasonOf, unseenWhy, warningBeside } from './changeChain';
import { emptyForLost, isRequestMark, nameFault, onlyOnRecord, secretProblems, secretsOf, storesAfter, toStore, unfitFiles, unfitValues } from './changes';
import { asSentence, HiddenValues } from './work';

const KIND = 'add';
const WORD = 'adding';

/**
 * What a person typed to add one bot. `form`: the id that the program gave the form when it opened it. `sourceId`: '' stands
 * for the source of the bot that the form has. `secrets`: the names in `vars` that are kept as secrets, whatever they are
 * called. `keep`: names whose stored value stays, and `keepToken` the same for a token. `repositories`: when it is absent, those
 * that wait stay. `request`: the mark of the request, which its work has on its chain and on its outcome.
 */
export interface AddForm {
  form: string;
  sourceId: string;
  name: string;
  vars: Record<string, string>;
  secrets?: string[];
  files?: configFileManager.BotConfigFile[];
  repositories?: Array<{ name: string; url: string; branch?: string; githubToken?: string; keepToken?: true }>;
  keep?: string[];
  request?: string;
}

/** `opId`: the id of the work. `id` in a refusal: the bot that has the form already. `problems`: the settings that a refusal is about. */
export interface AddAnswer {
  status: number;
  body: { success: true; id: string; name: string; opId: string; again: boolean } | { success: false; error: string; id?: string; problems?: Array<{ key: string; text: string }> };
}

// ─── The record of a work, and its end ───

/** What happened to the parts of an add. Every reason in it is cleaned (reasonOf). */
interface Add {
  name: string;
  /** What ended the add, or came before its end, while the chain waited after a cut. */
  since?: 'started' | 'worked';
  built?: { warning?: string } | { failed: string };
  /** Why the step `start` was not saved, so that nothing was started. */
  unsaved?: string;
  /** Docker gave no list before the start, so nothing was started. */
  unlisted?: true;
  /** The stop before the start, which then was not made. */
  stopped?: { failed: string } | { unconfirmed: string };
  /** After a stop and a start: docker shows the container from before, or did not answer. */
  replaced?: 'no' | 'unknown';
  started?: { left: string[]; doubts: string[]; warning?: string; stays?: LaneResult['stays'] } | { failed: string };
  /** The app's container after a failed build or start, null for none, absent when docker did not answer. */
  app?: string | null;
}

/** The outcome of the work and its text: the one place that makes them, in the first run and after a cut. */
function endOf({ name, since, built, unsaved, unlisted, stopped, replaced, started, app }: Add): LaneResult {
  const end = (outcome: WorkOutcome, text: string, more: Partial<LaneResult> = {}): LaneResult =>
    ({ ...(outcome === 'good' ? { success: true } : { success: false, error: text, ...(outcome === 'unsure' ? { unsure: true as const } : {}) }), text, ...more });
  const added = `${name} was added and built`;

  if (since === 'started') return end('good', `${name} was added. It was started since, so the manager had nothing left to do for the add.`);
  if (since === 'worked') return end('unsure', `${name} was added. The manager stopped before it had built and started it, and ${name} was worked on since, so nothing more was done. Try again goes on with it.`);
  if (built && 'failed' in built) {
    const runs = app === undefined ? " Can't confirm whether it runs: docker did not answer." : app === null ? '' : ' It still runs as it was started before.';
    return end('bad', `${name} was added, but it could not be built: ${built.failed}.${runs}`);
  }
  if (unsaved !== undefined) return end('bad', `${added}, but it was not started: the manager could not save that it was built (${unsaved}).`);
  if (unlisted) return end('bad', `${added}, but it was not started: docker did not say whether a part of it runs already.`);
  if (stopped) {
    return 'failed' in stopped ? end('bad', `${added}, but the one that runs could not be stopped: ${stopped.failed}.`)
      : end('unsure', `${added}. Can't confirm whether the one that ran was stopped: ${stopped.unconfirmed}.`);
  }
  if (replaced) return end('unsure', `${added}. Can't confirm that it was restarted: ${replaced === 'no' ? 'docker still shows the container from before' : 'docker did not answer'}.`);
  if (!started || 'failed' in started) {
    const reason = started?.failed ?? 'unknown error';
    if (app === undefined) return end('unsure', `${added}. Its start failed, and can't confirm whether it runs: docker did not answer. ${reason}.`);
    if (app === null) return end('bad', `${added}, but it could not be started: ${reason}.`);
    return end('unsure', `${added}, and it runs, but its start did not end well: ${reason}.`);
  }

  const { left, doubts, stays } = started;
  const base = `${name} was added and started`;
  const warning = [built?.warning, started.warning].filter(Boolean).join('; ') || undefined;
  if (left.length > 0) {
    const rest = doubts.length > 0 ? ` Can't confirm that it uses the rest: ${doubts.join('; ')}.` : '';
    return end('bad', `${base}, but not everything is in use: ${left.join('; ')}.${rest}${warning ? ` ${asSentence(warning)}` : ''}`);
  }
  if (doubts.length > 0) return end('unsure', `${base}, but can't confirm that it uses everything: ${doubts.join('; ')}.`, { warning });
  return end('good', `${base}.`, { online: true, warning, ...(stays ? { stays: { besides: [built?.warning, stays.besides].filter(Boolean).join('; ') || undefined } } : {}) });
}

// ─── The form ───

const FIELDS = ['form', 'sourceId', 'name', 'vars', 'secrets', 'files', 'repositories', 'keep', 'request'];
const FILE_FIELDS = ['path', 'body', 'readOnly', 'enabled', 'defaultHash'];
const REPOSITORY_FIELDS = ['name', 'url', 'branch', 'githubToken', 'keepToken'];

/** The first field of the form that the manager does not know, which it would else leave out without a word. */
function unknownField(form: AddForm): string | undefined {
  const other = (value: object, known: string[], place = '') => {
    const field = Object.keys(value).find(key => !known.includes(key));
    return field === undefined ? [] : [`${place}${field}`];
  };
  return [...other(form, FIELDS), ...(form.files ?? []).flatMap(f => other(f, FILE_FIELDS, 'files.')), ...(form.repositories ?? []).flatMap(r => other(r, REPOSITORY_FIELDS, 'repositories.'))][0];
}

/** What the answer of a refused add says of what it had saved. */
function leftText(left: containerManager.LeftOfAdd): string {
  if (typeof left === 'object') return ` Can't confirm whether what it had saved is removed: ${left.unchecked}.`;
  if (left === 'nothing') return '';
  if (left === 'until the list reads') return ' What it had saved stays until the manager can read its list of bots again.';
  if (left === 'for good') return ' What it had saved stays in its folder.';
  return ' What it had saved is removed at the next start of the manager.';
}

/** The bot that this form added. */
const botOf = (form: string): string | undefined => containerManager.listedBots()?.find(b => b.addForm === form)?.id;

type Problem = { key: string; text: string };
/** Why a request is refused, without its ending. */
interface Refused { status: number; text: string; problems?: Problem[] }
const refusal = (status: number, text: string): Refused => ({ status, text });
/** One refusal with every problem; null without one. */
const refusalFor = (problems: Problem[]): Refused | null => (problems.length === 0 ? null : { status: 400, text: problems.map(p => p.text).join(' '), problems });

const answer = (status: number, error: string, id?: string): AddAnswer => ({ status, body: { success: false, ...(id ? { id } : {}), error } });
/** The answer to a request that stored nothing. `id`: the bot it is about, absent for a new add. */
function answerOf({ status, text, problems }: Refused, id?: string): AddAnswer {
  const told = id && /nothing was changed\.?$/i.test(text) ? text : `${text}${/[.!?]$/.test(text) ? '' : '.'} Nothing was ${id ? 'changed' : 'added'}.`;
  const { status: code, body } = answer(status, told, id);
  return { status: code, body: { ...body, ...(problems ? { problems } : {}) } as AddAnswer['body'] };
}

const unknownRefusal = (form: AddForm): Refused | null => {
  const field = unknownField(form);
  return field === undefined ? null : refusal(400, `The form could not be read: the manager does not know its field ${field}`);
};

/** The address of the bot's code; null for a ready image. */
const addressOf = (source: SourceMeta | null): string | null => (source?.sourceType === 'docker-image' ? null : source?.url ?? null);

/** The secrets of a bot and the texts of its settings files, as they are stored now. */
const secretsNow = (bot: InstanceConfig): string[] => [...containerManager.recordSecrets(bot), ...configFileManager.getConfigFiles(bot.id).map(f => f.body).filter(Boolean)];

/** What no answer and no line may show of a request: what its form types, and what `bot` has before it. */
function hiddenOf(form: AddForm | undefined, bot: InstanceConfig | null = null): HiddenValues {
  const hidden = new HiddenValues();
  if (bot) hidden.addTyped(secretsNow(bot));
  if (!form) return hidden;
  const { vars, secrets = [], files = [], repositories = [] } = form;
  const chosen = [...secrets, ...(bot ? envManager.getEnvVarsWithStatus(bot.id).chosen : [])];
  hidden.addTyped([...secretsOf({ settings: vars }, { vars, chosen }), ...files.map(f => f.body), ...repositories.flatMap(r => r.githubToken ?? [])]);
  return hidden;
}
const reasonIn = (err: unknown, hidden: HiddenValues): string => containerManager.errorText(err, text => hidden.clean(text)).replace(/\.+$/, '');

// ─── A bot whose add is not done ───

/** Why a form sent again, or Try again (`again`), may not go on with this bot now; null when it may. Nothing waits in it. */
function againRefusal(id: string, again = false): AddAnswer | null {
  const bot = containerManager.getBot(id);
  if (!bot) {
    const { status, error } = containerManager.noBot();
    return again ? answer(status, error) : answer(409, `This form has added a bot already. Can't confirm how it is now: ${error}`, id);
  }
  const name = bot.displayName;
  if (!containerManager.addIsOpen(bot)) return answer(409, `${name} was added already. Change it in its settings.`, id);
  const op = containerManager.isBotBusy(id);
  if (op) return answerOf(refusal(409, beingWorkedOn(name, op)), id);
  if (bot.chain) return answer(409, chainOpenText(bot.chain), id);
  const state = bot.maintenance?.state ?? 'running';
  if (state !== 'running') return answerOf(refusal(409, `${name} is set to ${state === 'off' ? 'Off' : 'Maintenance'}. Press Start first; what is still missing of the add can be tried again after that.`), id);
  if (again && containerManager.formNames(bot)?.mixed) return answer(409, "Can't confirm that all of the changed form was saved. Send the form again.", id);
  return null;
}

/** againRefusal in the turn that stores, with what refuses a start as well. */
function refusalNow(id: string, again = false): AddAnswer | null {
  if (containerManager.isShuttingDown()) return answer(503, containerManager.SHUTDOWN_REFUSAL, id);
  const no = againRefusal(id, again);
  if (no) return no;
  const preflight = containerManager.startPreflightRefusal(id);
  return preflight && answerOf(refusal(409, preflight.error), id);
}
function buildRefusal(id: string): AddAnswer | null {
  const preflight = containerManager.buildPreflightRefusal(id);
  return preflight && answerOf(refusal(409, preflight.error), id);
}

// ─── The checks of a request ───

/** The body of a request with a form is over 2 MB, or cut or damaged. */
export const ADD_BODY = {
  tooLarge: 'The form is too large: more than 2 MB. Nothing was added.',
  damaged: 'The form arrived damaged, so it could not be read. Send it again. Nothing was added.',
};

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): boolean => typeof value === 'string';
const isListOf = (value: unknown, item: (entry: unknown) => boolean): boolean => Array.isArray(value) && value.every(item);
const has = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);

/** The first field of the form that has the wrong type; the path and the text of a file have to be there. */
function wrongField(given: Record<string, unknown>): string | undefined {
  const { sourceId, name, vars, secrets, files, repositories, keep, request } = given;
  if (!isText(sourceId)) return 'sourceId';
  if (!isText(name)) return 'name';
  if (!isObject(vars) || !Object.values(vars).every(isText)) return 'vars';
  if (secrets !== undefined && !isListOf(secrets, isText)) return 'secrets';
  if (files !== undefined && !isListOf(files, isObject)) return 'files';
  if (repositories !== undefined && !isListOf(repositories, isObject)) return 'repositories';
  if (keep !== undefined && !isListOf(keep, isText)) return 'keep';
  if (request !== undefined && !isRequestMark(request)) return 'request';
  const inList = (list: unknown, place: string, types: Record<string, string>, required: string[] = []) => (list as Array<Record<string, unknown>> | undefined ?? [])
    .flatMap(entry => Object.keys(types).filter(field => (entry[field] !== undefined || required.includes(field)) && typeof entry[field] !== types[field])).map(field => `${place}.${field}`);
  const keepsToken = (repositories as Array<Record<string, unknown>> | undefined ?? []).some(r => r.keepToken !== undefined && r.keepToken !== true);
  return [
    ...inList(files, 'files', { path: 'string', body: 'string', readOnly: 'boolean', enabled: 'boolean', defaultHash: 'string' }, ['path', 'body']),
    ...inList(repositories, 'repositories', { name: 'string', url: 'string', branch: 'string', githubToken: 'string' }),
    ...(keepsToken ? ['repositories.keepToken'] : []),
  ][0];
}

/** What a form sent again finds on its bot. `saved`: the stored values that read. */
interface Held { bot: InstanceConfig; stores: containerManager.BotStores; saved: Record<string, string>; names: containerManager.FormNames }

/** Why the settings can't have these names. `offered`: the names that the form or the bot has already. A name that can be a pasted secret is told by its place alone. */
function namesRefusal(vars: Record<string, string>, source: SourceMeta, offered: string[], saved: Record<string, string> = {}): Refused | null {
  const fault = (name: string, at: number): string | null => {
    if (name === '') return null;
    if (/^[0-9]+$/.test(name)) return 'A setting has a name of digits only. Give it a name that begins with a letter.';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return `The name of setting ${at + 1} has a character that is not a letter, a digit or "_", or begins with a digit.`;
    const looksSecret = name.length >= 20 && /[0-9]/.test(name) && !(/^[A-Z0-9_]+$/.test(name) && name.includes('_'));
    return looksSecret ? `The name of setting ${at + 1} looks like a secret. Put the secret into the value and give the setting a short name.` : null;
  };
  const names = Object.keys(vars);
  const wrong = names.flatMap((name, at) => { const text = offered.includes(name) ? null : fault(name, at); return text ? [{ name, text }] : []; });
  if (wrong.length > 0) {
    const declared = source.sourceType === 'docker-image' ? envManager.envVarsFromImageConfig(dockerClient.inspectImageEnv(source.imageRef || '') ?? []) : [];
    const first = wrong.find(({ name }) => !declared.some(v => v.key === name));
    if (first) return refusal(400, first.text);
  }
  // A person can have stored a name that only the manager writes, and a form filled from there sends it back.
  const lost = names.filter(name => !(has(saved, name) && saved[name] === vars[name])).map(name => nameFault(name, addressOf(source))).find(text => text !== null);
  return lost ? refusal(400, lost) : null;
}

/** Why the values that the form keeps can't stay. `address`: the setting with the address of the bot's database. */
function keepRefusal(keep: string[], vars: Record<string, string>, source: SourceMeta, offered: string[], address: string | undefined, held?: Held): Refused | null {
  for (const name of keep) {
    if (has(vars, name) || (held && has(held.saved, name))) continue;
    if (held?.stores.lost.includes(name)) {
      const settled = name === address && hasDatabase(held.bot);
      return refusal(409, `The stored value of ${name} can't be read any more; ${settled ? `enter it in the settings of ${held.bot.displayName}` : 'type it again'}`);
    }
    // A build made the address after the form was filled, and took it back when it failed: the next one makes it again.
    if (held && name === address && !held.names.vars.includes(name)) continue;
    return namesRefusal({ [name]: '' }, source, offered) ? refusal(400, 'The form could not be read: keep names a setting that the bot does not have')
      : refusal(409, `The manager has no value for ${name} any more; type it again`);
  }
  return null;
}

/** Why a form can't change these settings of a bot that has its database. */
function databaseRefusal(vars: Record<string, string>, { url, mode }: CompanionDbSpec['env'], { bot, saved }: Held): Refused | null {
  const bare = (text: string) => text.replace(/\s+/g, '');
  const same = (key: string) => !has(vars, key) || vars[key].trim() === (saved[key] ?? '').trim();
  const sameCode = bot.fleetJoin && bare(vars[url] ?? '') === bare(bot.fleetJoin.code);
  if (!same(url) && !sameCode) return refusal(409, `${bot.displayName} has its database by now, so the address of its database can't be changed in this form`);
  return mode && !same(mode.key) ? refusal(409, `${bot.displayName} has its database by now, so where it keeps its data can't be changed in this form`) : null;
}

function filesRefusal(files: configFileManager.BotConfigFile[], held?: Held): Refused | null {
  const seen = new Set<string>();
  for (const { path } of files) {
    if (path === '') return refusal(400, 'A settings file has no path');
    if (!path.startsWith('/') || path.split('/').includes('..')) return refusal(400, `The path of the settings file ${path} must begin with "/" and hold no "..".`);
    if (seen.has(path)) return refusal(400, `The settings file ${path} is in the list twice`);
    seen.add(path);
  }
  const unfit = refusalFor(unfitFiles(files));
  if (unfit || !held) return unfit;
  const { stores, names, bot } = held;
  const outside = files.find(({ path, body }) => !names.files.includes(path) && stores.files.some(f => f.path === path && (f.body !== body || stores.unreadable.includes(path))));
  if (outside) return refusal(409, `The settings file ${outside.path} was stored outside this form. Change it in the settings of ${bot.displayName}.`);
  return refusalFor(emptyForLost(files, stores.unreadable));
}

const CODE_UNREAD = 'The files of the code could not be read';

/** Why the code of this source can't be used now. */
function codeRefusal(source: SourceMeta): Refused | null {
  if (source.sourceType === 'docker-image') return null;
  const repoPath = sourceManager.getSourceRepoPath(source.id);
  if (!sourceManager.isSourceCloned(source) || !cloneEnded(repoPath)) return refusal(409, 'The code is not on this machine yet; get it first');
  try {
    repoComposeEnv(repoPath);
  } catch {
    return refusal(409, CODE_UNREAD);
  }
  return null;
}

/** The collections of the form, each with its token; one with `keepToken` and none typed takes the stored token of the entry that waits for the same address and branch. */
function readRepositories(form: AddForm, takes: boolean, held?: Held): { repos?: ModuleRepoEntry[] } | Refused {
  const { repositories: given } = form;
  if (!given?.length) return { repos: given && [] };
  const read = readFirstRepos(given, takes, held?.bot.displayName ?? form.name.trim());
  if ('error' in read) return refusal(read.status, read.error);
  const repos = read.repos.map((repo, at) => (given[at].keepToken && !repo.githubToken
    ? { ...repo, githubToken: held?.bot.firstRepos?.find(waiting => repoKey(waiting) === repoKey(repo))?.token ?? '' } : repo));
  const none = repos.find(repo => repo.githubToken === '');
  return none ? refusal(409, `The manager has no readable token for the module repository ${none.name} any more; type it again`) : { repos };
}

/** A form that may be stored. `settings`, `removed`: what a form sent again writes and takes away. `stays`: the names of the form before that this one does not type and whose values stand. */
interface Checked { form: AddForm; settings: Record<string, string>; removed: string[]; stays: string[] }

/** The form as it is stored, or why it is refused. Nothing waits in it, so what it looked at still holds when the form is stored. `held`: for a form that has a bot. */
function checkedForm(form: AddForm, mode: DeploymentMode, held?: Held): Checked | Refused {
  const fault = sourceManager.sourceRegistryFault();
  if (fault) return refusal(503, fault);
  const keyProblem = envManager.secretKeyProblem();
  if (keyProblem) return refusal(503, `Secrets cannot be saved: ${keyProblem}`);

  // The record of a bot from an image names no source.
  const own = held && (held.bot.sourceId ?? held.names.source);
  if (held && form.sourceId !== '' && form.sourceId !== own) return refusal(409, `This form belongs to ${held.bot.displayName}, whose code comes from another address. Open a new form for the other address.`);
  const source = sourceManager.getSource(own ?? form.sourceId);
  if (!source) return refusal(409, "The address of the code is not in the manager's list any more");
  const noCode = codeRefusal(source);
  if (noCode) return noCode;
  const { vars: rows, composeSets, detection } = formRows(source, mode);
  if (detection?.tokenFilesUnread) return refusal(409, CODE_UNREAD);
  if (!held && !isUsableName(form.name)) return refusal(400, 'Give the bot a name with at least one letter or digit');

  const { saved = {}, stores } = held ?? {};
  const offered = [...rows.map(r => r.key), ...Object.keys(saved), ...(stores?.lost ?? [])];
  const badName = namesRefusal(form.vars, source, offered, saved);
  if (badName) return badName;

  const named = form.secrets ?? [];
  // What is stored as a secret is shown as blank, so a blank for it is no typed value.
  const keptSecret = (key: string) => !!stores && (stores.lost.includes(key) || envManager.isSensitive(key, saved[key], stores.chosen));
  const leftOut = (key: string, value: string) => value.trim() === ''
    && (keptSecret(key) || named.includes(key) || composeSets.includes(key) || envManager.isSensitive(key, value, stores?.chosen ?? []) || rows.some(r => r.key === key && r.sensitive));
  const vars = Object.fromEntries(Object.entries(form.vars).filter(([key, value]) => !leftOut(key, value)));
  const secrets = named.filter(key => has(vars, key));
  const caps = findAppCapabilities(addressOf(source));
  const database = caps?.companionDb?.env;
  const keep = (form.keep ?? []).filter(key => !has(vars, key));
  const unkept = keepRefusal(keep, vars, source, offered, database?.url, held) ?? (held && database && hasDatabase(held.bot) ? databaseRefusal(vars, database, held) : null);
  if (unkept) return unkept;

  const { filled, ...change } = changeOf(vars, keep, rows, database, held);
  const unfit = unfitValues(vars);
  const wrong = refusalFor(secretProblems({ settings: vars, secrets }, addressOf(source), { chosen: stores?.chosen }))
    ?? refusalFor([...unfit, ...formProblems(rows, vars, filled).filter(p => !unfit.some(u => u.key === p.key))]);
  if (wrong) return wrong;

  const files = (form.files ?? []).map(f => ({ ...f, path: f.path.trim() }));
  const badFile = filesRefusal(files, held);
  if (badFile) return badFile;
  const read = readRepositories(form, !!caps?.firstRepos, held);
  if ('status' in read) return read;
  return { ...change, form: { ...form, vars, secrets, files: withDefaultHashes(files, source.sourceType === 'docker-image' ? null : source.id, stores?.files), repositories: read.repos } };
}

const hasDatabase = (bot: InstanceConfig): boolean => !!(bot.fleetDb || bot.fleetJoin);

/** What a form with these values changes on its bot. `filled`: the values that stand without being typed, by which the rows of the form are judged. */
function changeOf(vars: Record<string, string>, keep: string[], rows: WizardEnvVar[], database: CompanionDbSpec['env'] | undefined, held?: Held): Omit<Checked, 'form'> & { filled: Record<string, string> } {
  const { saved = {}, names } = held ?? {};
  const before = names?.vars ?? [];
  const settled = held && database && hasDatabase(held.bot) ? [database.url, ...(database.mode ? [database.mode.key] : [])] : [];
  const settings = Object.fromEntries(Object.entries(vars).filter(([key]) => !settled.includes(key)));
  const filled = Object.fromEntries([...keep, ...settled].filter(key => has(saved, key)).map(key => [key, saved[key]]));
  const created = database?.mode;
  if (created && !has(vars, created.key) && !has(filled, created.key)) {
    const elsewhere = has(saved, created.key) && !before.includes(created.key);
    filled[created.key] = elsewhere ? saved[created.key] : created.value;
    if (!elsewhere && !settled.includes(created.key)) settings[created.key] = created.value;
  }
  // The person did not see a row that the form hides, so what is stored under it was not taken away.
  const hidden = hiddenRows(rows, { ...filled, ...vars });
  const stays = before.filter(key => settled.includes(key) || (!has(vars, key) && (keep.includes(key) || hidden.includes(key))));
  return { settings, filled, stays, removed: before.filter(key => !has(settings, key) && !stays.includes(key)) };
}

/** The answer to a request with a form: a new bot, or the one that the form has added when its add is not done. The form is checked whole, and a refusal has stored nothing. */
export async function addChecked(given: unknown): Promise<AddAnswer> {
  let read: AddForm | undefined;
  let id: string | undefined;
  try {
    if (!isObject(given)) return answerOf(refusal(400, 'The form could not be read: it is no JSON object'));
    if (!isUuid(given.form as string)) return answerOf(refusal(400, 'The form could not be read: form has the wrong type'));
    // Whatever else the request holds: this settles a lost answer.
    id = botOf(given.form as string);
    const no = id && againRefusal(id);
    if (no) return no;
    const field = wrongField(given);
    if (field !== undefined) return answerOf(refusal(400, `The form could not be read: ${field} has the wrong type`), id);
    const form = given as unknown as AddForm;
    read = form;
    const unknown = unknownRefusal(form);
    if (unknown) return answerOf(unknown, id);
    if (form.secrets?.some(name => !has(form.vars, name))) return answerOf(refusal(400, 'The form could not be read: secrets names a setting that is not in vars'), id);
    return await addOrAgain(form);
  } catch (err) {
    return answerOf(refusal(500, reasonIn(err, hiddenOf(read, id ? containerManager.getBot(id) : null))), id);
  }
}

/** Waits for the deployment mode, then checks the form and stores it in one turn, on the bot that has it by then or as a new one. */
async function addOrAgain(form: AddForm): Promise<AddAnswer> {
  let id = botOf(form.form);
  const reasonOfThrow = (err: unknown): string => reasonIn(err, hiddenOf(form, id ? containerManager.getBot(id) : null));
  try {
    let mode: DeploymentMode;
    try {
      mode = await getDeploymentMode();
    } catch (err) {
      return answerOf(refusal(503, reasonOfThrow(err)), id);
    }
    id = botOf(form.form);
    if (id) return formAgain(id, form, mode);
    if (containerManager.isShuttingDown()) return answer(503, containerManager.SHUTDOWN_REFUSAL);
    const checked = checkedForm(form, mode);
    return 'status' in checked ? answerOf(checked) : await addBot(checked.form);
  } catch (err) {
    return answerOf(refusal(500, reasonOfThrow(err)), id);
  }
}

const newChain = (step: 'build' | 'start', more: { commit?: string; request?: string }): ChainRecord => ({
  id: uuidv4(), kind: KIND, step, startedAt: new Date().toISOString(), before: { state: 'running', ran: false },
  ...(more.commit ? { commit: more.commit } : {}), ...(more.request ? { request: more.request } : {}),
});

/** Stores the form as a new bot, or nothing of it, and answers; the work goes on by itself. The form is taken as checked. A form that has a bot by then goes on with it. */
export async function addBot(form: AddForm): Promise<AddAnswer> {
  // Asked again in the turn of the save. Here it settles a lost answer also while the source is gone or docker is silent.
  const known = botOf(form.form);
  const unknown = unknownRefusal(form);
  if (unknown) return answerOf(unknown, known);
  if (known) return againRefusal(known) ?? addOrAgain(form);

  const { sourceId, name, vars, secrets = [], files = [] } = form;
  const unkept = refusalFor(secretProblems({ settings: vars, secrets }, addressOf(sourceManager.getSource(sourceId))));
  if (unkept) return answerOf(unkept);
  const repos = (form.repositories ?? []).map(({ keepToken: _kept, ...r }) => ({ ...r, branch: r.branch || 'main' }));
  const rec = newChain('build', form);
  let refused: containerManager.LeftOfAdd | undefined;
  try {
    const bot = await containerManager.createInstance({ sourceId, displayName: name, envVars: vars, secrets }, {
      form: form.form, source: sourceId, files, repos, chain: rec,
      begin: ({ id }) => begin(id, rec),
      refused: (left) => { refused = left; },
    });
    return { status: 200, body: { success: true, id: bot.id, name: bot.displayName, opId: rec.id, again: false } };
  } catch (err) {
    if (err instanceof containerManager.AddedAlready) return againRefusal(err.botId) ?? addOrAgain(form);
    const typed = hiddenOf(form);
    const why = reasonIn(err, typed);
    const error = !refused ? `${why}. Nothing was added.`
      : `${name} was not added: the manager could not save what you typed (${why}).${typed.clean(leftText(refused))}`;
    return answer(500, error);
  }
}

const goesOn = ({ id, displayName }: InstanceConfig, { id: opId }: ChainRecord): AddAnswer => ({ status: 200, body: { success: true, id, name: displayName, opId, again: true } });

/** Puts the form in the place of the one that the bot has, or changes nothing, and answers; the bot is then built and started. Nothing waits in it. */
function formAgain(id: string, form: AddForm, mode: DeploymentMode): AddAnswer {
  const no = refusalNow(id) ?? buildRefusal(id);
  if (no) return no;
  const bot = containerManager.getBot(id)!;
  const stores = containerManager.storesOf(id)!;
  const unread = !stores.envRead ? 'storage.json' : !stores.filesRead ? 'configFiles.json' : null;
  if (unread) return answerOf(refusal(409, `The stored values or settings files of ${bot.displayName} can't be read (${unread}), so the changed form can't replace them`), id);
  const names = containerManager.formNames(bot)!;
  const checked = checkedForm(form, mode, { bot, stores, names, saved: { ...onlyOnRecord(stores), ...stores.vars } });
  if ('status' in checked) return answerOf(checked, id);

  const { settings, removed, stays, form: { vars, secrets, files = [], repositories } } = checked;
  const changes = { settings, removed, secrets };
  const { after } = storesAfter(changes, stores);
  const parts = toStore({ changes, stores, after, marks: true });
  const adding: AddingRecord = { vars: [...new Set([...Object.keys(vars).filter(key => has(settings, key)), ...stays])], files: files.map(f => f.path), source: bot.sourceId ?? names.source };
  // Once the stores are replaced nothing knows these any more, while the app that runs and its compose file still hold them.
  const earlier = secretsNow(bot);
  const hidden = hiddenOf(checked.form, bot);
  const rec = newChain('build', form);
  const end = containerManager.storeFormAgain(id, rec, {
    ...parts, files: filesChange(files, names.files, stores),
    record: (inst) => {
      parts.record(inst);
      if (repositories?.length) inst.firstRepos = containerManager.firstRepoEntries(repositories.map(r => ({ ...r, branch: r.branch || 'main' })));
      else if (repositories) delete inst.firstRepos;
    },
  }, adding, text => containerManager.cleanNow(id, hidden.clean(text)));
  if (end.why !== undefined) {
    const why = end.why.replace(/\.+$/, '');
    return answer(500, end.files === 'new' || end.env === 'new' ? `Only a part of what you changed was saved (${why}). Send the form again.`
      : `What you changed could not be saved (${why}). Nothing was changed.`, id);
  }
  begin(id, rec, earlier);
  return goesOn(bot, rec);
}

/** What the store of the settings files gets from a form; absent when each of its files stands there as the form has it, and none that the form before had is left over. */
function filesChange(files: configFileManager.BotConfigFile[], before: string[], stores: containerManager.BotStores): containerManager.ChangesToStore['files'] {
  const removed = before.filter(path => !files.some(f => f.path === path) && stores.files.some(f => f.path === path));
  const stands = (sent: configFileManager.BotConfigFile) => stores.files.some(f => f.path === sent.path && f.body === sent.body && !stores.unreadable.includes(f.path)
    && f.readOnly === sent.readOnly && (f.enabled !== false) === (sent.enabled !== false) && f.defaultHash === (sent.defaultHash || f.defaultHash));
  return removed.length === 0 && files.every(stands) ? undefined : { changed: files, removed, whole: true };
}

/** Try again: builds or only starts the bot as it is stored now, when its add is not done. Nothing but the chain is stored. */
export async function goOnWithAdd(id: string, given: unknown): Promise<AddAnswer> {
  const reasonOfThrow = (err: unknown): string => reasonIn(err, hiddenOf(undefined, containerManager.getBot(id)));
  try {
    const no = againRefusal(id, true);
    if (no) return no;
    const request = isObject(given) ? given.request : undefined;
    if (request !== undefined && !isRequestMark(request)) return answerOf(refusal(400, 'The request could not be read: request has the wrong type'), id);
    let mode: DeploymentMode;
    try {
      mode = await getDeploymentMode();
    } catch (err) {
      return answerOf(refusal(503, reasonOfThrow(err)), id);
    }

    const late = refusalNow(id, true);
    if (late) return late;
    const bot = containerManager.getBot(id)!;
    const commit = bot.lastBuiltCommit ?? undefined;
    // Without the commit in place, a start whose image is gone would build the newest code.
    const starts = (bot.sourceType === 'docker-image' || !!commit) && containerManager.startIsEnough(containerManager.storesOf(id)!, mode);
    const noBuild = starts ? null : buildRefusal(id);
    if (noBuild) return noBuild;
    const rec = newChain(starts ? 'start' : 'build', { commit: starts ? commit : undefined, request: request as string | undefined });
    const { mixed: _whole, ...names } = containerManager.formNames(bot)!;
    try {
      const open = containerManager.openChainIf(id, rec, (inst) => { inst.adding = names; });
      if (open) return answer(409, open, id);
    } catch (err) {
      return answerOf(refusal(500, `The manager could not save that the adding of ${bot.displayName} goes on (${reasonOfThrow(err)})`), id);
    }
    begin(id, rec);
    return goesOn(bot, rec);
  } catch (err) {
    return answerOf(refusal(500, reasonOfThrow(err)), id);
  }
}

/** Takes the bot's lock in the turn that saved the bot. `earlier`: what was secret on it before that save. */
function begin(botId: string, rec: ChainRecord, earlier: string[] = []): void {
  const run = () => {
    if (earlier.length > 0) containerManager.hideInOp(botId, earlier);
    return runAdd(botId, rec);
  };
  containerManager.runChain(botId, rec, 'person', run)
    .catch(err => console.error(`[Error] ${botId}: its ${WORD} stopped on an unexpected error: ${reasonOf(botId, err)}`))
    .finally(() => { if (containerManager.getBot(botId)) containerManager.broadcastBotUpdated(botId); });
}

// ─── The build and the start ───

/** The work of an add, from the step of its chain: the first run, Try again, and the one after a cut. */
async function runAdd(botId: string, rec: ChainRecord): Promise<LaneResult> {
  const bot = containerManager.getBot(botId);
  const add: Add = { name: bot?.displayName ?? botId };
  const log = logCollectors.get(botId);
  containerManager.hideInOp(botId, configFileManager.getConfigFiles(botId).map(f => f.body));
  if (rec.step === 'start') containerManager.listSteps(botId, ['fetch', 'build'], 'done');
  if (rec.resumed) {
    if (bot && !bot.adding) return endOf({ ...add, since: 'started' });
    if (workedSince(botId, rec) || await anotherVersion(botId, rec)) return endOf({ ...add, since: 'worked' });
    containerManager.noteResumed(botId, WORD);
  } else {
    // The answer is on its way before docker is asked.
    await new Promise(resolve => setImmediate(resolve));
  }

  containerManager.listSteps(botId, [...(rec.step === 'start' ? [] : ['fetch', 'build']), 'start']);
  let { commit } = rec;
  let began: 'built' | 'started' = 'started';
  try {
    if (rec.step !== 'start') {
      began = 'built';
      const built = await containerManager.buildBotInOp(botId, KIND, { forStart: true });
      add.built = built.success ? { warning: built.warning } : { failed: reasonOf(botId, built.error) };
      if (!built.success) return await ended(botId, add);
      log.closeStep('done', 'build');
      began = 'started';
      commit = built.commit;
      try {
        containerManager.chainStep(botId, rec.id, 'start', { commit });
      } catch (err) {
        return endOf({ ...add, unsaved: reasonOf(botId, err) });
      }
    }

    const live = await containerManager.liveContainerNames(botId);
    if (!live) return endOf({ ...add, unlisted: true });
    const replaces = live.length > 0;
    const started = replaces ? await containerManager.replaceAppInOp(botId, KIND, { commit }) : await containerManager.startBotInOp(botId, KIND, { commit });
    if (started.stopped === false) {
      if (started.error === containerManager.STOP_UNSEEN) return endOf({ ...add, unlisted: true });
      const why = reasonOf(botId, started.error);
      return endOf({ ...add, stopped: started.unsure ? { unconfirmed: why } : { failed: why } });
    }
    if (!started.success && started.unsure) return endOf({ ...add, replaced: 'no' });
    if (started.success) {
      log.closeStep('done');
      if (replaces && await appOf(botId) === undefined) return endOf({ ...add, replaced: 'unknown' });
      const doubts = [...(started.unconfirmed ?? []).map(doubtOf), unseenWhy(started)].filter((why): why is string => why !== null);
      const told = [...(started.listed ?? []), ...(started.unconfirmed ?? [])];
      add.started = {
        left: (started.notApplied ?? []).map(entry => reasonOf(botId, entry)), doubts: [...new Set(doubts)].map(doubt => reasonOf(botId, doubt)),
        warning: warningBeside(started.warning, told), ...(started.stays ? { stays: { besides: warningBeside(started.stays.besides, told) } } : {}),
      };
      return endOf(add);
    }
    add.started = { failed: reasonOf(botId, started.error) };
  } catch (err) {
    console.error(`[Error] ${botId}: its ${WORD} stopped on an unexpected error: ${reasonOf(botId, err)}`);
    add[began] = { failed: reasonOf(botId, err) };
  }
  return ended(botId, add);
}

/** endOf after a look at the app, which tells whether the bot runs. */
async function ended(botId: string, add: Add): Promise<LaneResult> {
  return endOf({ ...add, app: await appOf(botId) });
}

chainRules.set(KIND, {
  word: WORD,
  text: (outcome, name, reason) => (outcome === 'good' ? `${name} was added and started.`
    : `Can't confirm how the ${WORD} of ${name} ended${reason ? `: ${reason.replace(/\.+$/, '')}` : ''}.`),
  resume: runAdd,
});
