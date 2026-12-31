/**
 * Add a bot as one operation: one turn stores a whole form as a new bot with an open chain, and the chain builds the bot,
 * starts it and waits for "online", also after a restart of the manager. Its rule is set when this module loads.
 */
import { v4 as uuidv4 } from 'uuid';
import { logCollectors } from '../build/logCollector';
import * as configFileManager from '../config/configFileManager';
import * as containerManager from '../docker/containerManager';
import type { LaneResult } from '../docker/containerManager';
import * as sourceManager from '../source/sourceManager';
import type { ChainRecord, WorkOutcome } from '../types';
import { beingWorkedOn, chainOpenText, chainRules, workedSince } from './chain';
import { anotherVersion, appOf, doubtOf, reasonOf, unseenWhy, warningBeside } from './changeChain';
import { secretProblems, secretsOf } from './changes';
import { asSentence, HiddenValues } from './work';

const KIND = 'add';
const WORD = 'adding';

/** What a person typed to add one bot. `form`: the id that the program gave the form when it opened it. `secrets`: the names in `vars` that are kept as secrets, whatever they are called. */
export interface AddForm {
  form: string;
  sourceId: string;
  name: string;
  vars: Record<string, string>;
  secrets?: string[];
  files?: configFileManager.BotConfigFile[];
  repositories?: Array<{ name: string; url: string; branch?: string; githubToken?: string }>;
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

const FIELDS = ['form', 'sourceId', 'name', 'vars', 'secrets', 'files', 'repositories'];
const FILE_FIELDS = ['path', 'body', 'readOnly', 'enabled', 'defaultHash'];
const REPOSITORY_FIELDS = ['name', 'url', 'branch', 'githubToken'];

/** The first field of the form that the manager does not know, which it would else leave out without a word. */
function unknownField(form: AddForm): string | undefined {
  const other = (value: object, known: string[], place = '') => {
    const field = Object.keys(value).find(key => !known.includes(key));
    return field === undefined ? [] : [`${place}${field}`];
  };
  return [...other(form, FIELDS), ...(form.files ?? []).flatMap(f => other(f, FILE_FIELDS, 'files.')), ...(form.repositories ?? []).flatMap(r => other(r, REPOSITORY_FIELDS, 'repositories.'))][0];
}

/** What a form that has added a bot already is told: what the first request became. */
function becameOf(id: string): AddAnswer {
  const refuse = (error: string): AddAnswer => ({ status: 409, body: { success: false, id, error } });
  const bot = containerManager.withoutRecordSecrets(containerManager.getBot(id));
  if (!bot) return refuse(`This form has added a bot already. Can't confirm how it is now: ${containerManager.noBotText()}`);
  const name = bot.displayName;
  if (!bot.adding) return refuse(`${name} was added already. Change it in its settings.`);
  const op = containerManager.isBotBusy(id);
  if (op) return refuse(`${beingWorkedOn(name, op)} Nothing was changed.`);
  if (bot.chain) return refuse(chainOpenText(bot.chain));
  const work = bot.lastWork;
  const told = work?.kind === KIND ? work.text : [`${name} was added, and no start with everything from the form has ended well since.`, work?.text].filter(Boolean).join(' ');
  // Start refuses a bot that runs, unless something is not applied.
  const key = bot.status === 'running' && !bot.pendingApply ? 'Restart' : 'Start';
  return refuse(bot.onlineWait ? told : `${told} Open the bot and press ${key}.`);
}

/** What the answer of a refused add says of what it had saved. */
function leftText(left: containerManager.LeftOfAdd): string {
  if (typeof left === 'object') return ` Can't confirm whether what it had saved is removed: ${left.unchecked}.`;
  if (left === 'nothing') return '';
  if (left === 'until the list reads') return ' What it had saved stays until the manager can read its list of bots again.';
  if (left === 'for good') return ' What it had saved stays in its folder.';
  return ' What it had saved is removed at the next start of the manager.';
}

/** Stores the form as a new bot, or nothing of it, and answers; the work goes on by itself. The form is taken as checked. */
export async function addBot(form: AddForm): Promise<AddAnswer> {
  const unknown = unknownField(form);
  if (unknown !== undefined) return { status: 400, body: { success: false, error: `The form could not be read: the manager does not know its field ${unknown}. Nothing was added.` } };
  // Asked again in the turn of the save. Here it settles a lost answer also while the source is gone or docker is silent.
  const known = containerManager.listedBots()?.find(bot => bot.addForm === form.form);
  if (known) return becameOf(known.id);

  const { sourceId, name, vars, secrets = [], files = [] } = form;
  const source = sourceManager.getSource(sourceId);
  const problems = secretProblems({ settings: vars, secrets }, source?.sourceType === 'docker-image' ? null : source?.url ?? null);
  if (problems.length > 0) return { status: 400, body: { success: false, error: `${problems.map(p => p.text).join(' ')} Nothing was added.`, problems } };
  const repos = (form.repositories ?? []).map(r => ({ ...r, branch: r.branch || 'main' }));
  const rec: ChainRecord = { id: uuidv4(), kind: KIND, step: 'build', startedAt: new Date().toISOString(), before: { state: 'running', ran: false } };
  let refused: containerManager.LeftOfAdd | undefined;
  try {
    const bot = await containerManager.createInstance({ sourceId, displayName: name, envVars: vars, secrets }, {
      form: form.form, source: sourceId, files, repos, chain: rec,
      begin: ({ id }) => begin(id, rec),
      refused: (left) => { refused = left; },
    });
    return { status: 200, body: { success: true, id: bot.id, name: bot.displayName, opId: rec.id, again: false } };
  } catch (err) {
    if (err instanceof containerManager.AddedAlready) return becameOf(err.botId);
    const typed = new HiddenValues();
    typed.addTyped([...secretsOf({ settings: vars }, { vars, chosen: secrets }), ...files.map(f => f.body), ...repos.flatMap(r => r.githubToken ?? [])]);
    const why = containerManager.errorText(err, text => typed.clean(text)).replace(/\.+$/, '');
    const error = !refused ? `${why}. Nothing was added.`
      : `${name} was not added: the manager could not save what you typed (${why}).${typed.clean(leftText(refused))}`;
    return { status: 500, body: { success: false, error } };
  }
}

/** Takes the bot's lock in the turn that saved the bot. */
function begin(botId: string, rec: ChainRecord): void {
  containerManager.runChain(botId, rec, 'person', () => runAdd(botId, rec))
    .catch(err => console.error(`[Error] ${botId}: its ${WORD} stopped on an unexpected error: ${reasonOf(botId, err)}`))
    .finally(() => { if (containerManager.getBot(botId)) containerManager.broadcastBotUpdated(botId); });
}

// ─── The build and the start ───

/** The work of an add, from the step of its chain: the first run, and the one after a cut. */
async function runAdd(botId: string, rec: ChainRecord): Promise<LaneResult> {
  const bot = containerManager.getBot(botId);
  const add: Add = { name: bot?.displayName ?? botId };
  const log = logCollectors.get(botId);
  containerManager.hideInOp(botId, configFileManager.getConfigFiles(botId).map(f => f.body));
  if (rec.resumed) {
    if (rec.step === 'start') containerManager.listSteps(botId, ['fetch', 'build'], 'done');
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
