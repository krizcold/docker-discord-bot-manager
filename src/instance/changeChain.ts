/**
 * The work of a save: one chain that stores every change of a request and puts the changes into use, and what the manager
 * makes of one that a restart cut. Its rule is set when this module loads.
 */
import { v4 as uuidv4 } from 'uuid';
import { logCollectors } from '../build/logCollector';
import * as containerManager from '../docker/containerManager';
import type { LaneResult } from '../docker/containerManager';
import * as envManager from '../env/manager';
import type { ChainRecord, WorkOutcome } from '../types';
import { chainRules, workedSince } from './chain';
import { asSentence } from './work';
import type { SaveNeeds } from './changeNeeds';
import { Answers, BotChanges, filesLost, inLine, inTurn, Judged, lostFilesText, NamedChanges, namesOf, readChanges, Refusal, RefusedChanges, refusedSave, refuseUnasked, secretsOf, toStore } from './changes';

const KIND = 'changes';
const WORD = 'use of the saved changes';

/** What the route answers. `opId`: the id of the work, absent when nothing was sent and nothing waits. */
export interface SaveAnswer {
  status: number;
  body: Refusal['body'] | { success: false; error: string; saved?: NamedChanges; notSaved?: NamedChanges }
    | { success: true; opId?: string; need: SaveNeeds['need']; starts?: boolean; saved: NamedChanges; missing?: string[] };
}

// ─── The record of a work, and its end ───

/** What happened to the parts of a save's work. Every reason in it is cleaned (reasonOf). */
interface Use {
  name: string;
  before: ChainRecord['before'];
  /** 'unknown': the manager stopped between the stores. `refused`: what the save says of a store that refused. */
  stores: 'all' | 'unknown' | { refused: string };
  /** The settings files that are on and do not decrypt, for a save that uses nothing. */
  lost?: string[];
  /** Another work came while the chain waited, so nothing was done. */
  passed?: true;
  built?: { warning?: string } | { failed: string };
  /** Why the step `start` was not saved, so that nothing was started. */
  unrecorded?: string;
  /** Why the order Running was refused. */
  refused?: string;
  /** Why an order Running that was given is not settled. */
  open?: string;
  started?: { left: string[]; doubts: string[]; warning?: string; stays?: LaneResult['stays'] } | { failed: string };
  /** The app's container, null for none. Absent before: not known. Absent after: docker did not answer. `renewed`: a start always makes a new one, since the manager built its image. */
  app: { before?: string | null; after?: string | null; renewed?: boolean };
  /** The dev site came on, by its address, or went. */
  site?: { on: string } | 'off';
}

/** The outcome of the work and its text: the one place that makes them, in the first run and after a cut. */
function endOf(use: Use): LaneResult {
  const { name, before, stores, built, started, app } = use;
  const end = (outcome: WorkOutcome, text: string, more: Partial<LaneResult> = {}): LaneResult =>
    ({ ...(outcome === 'good' ? { success: true } : { success: false, error: text, ...(outcome === 'unsure' ? { unsure: true as const } : {}) }), text, ...more });
  if (stores === 'unknown') return end('unsure', `Can't confirm which of your last changes to ${name} are saved: the manager stopped while it saved them. Open its settings and save again what is missing.`);
  if (stores !== 'all') return end('bad', stores.refused);

  const underOff = before.ran && before.state === 'off';
  const did = before.ran ? 'restarted' : 'started';
  const byContainer = (what: string): LaneResult => {
    if (app.after === undefined) return end('unsure', `Your changes are saved. Can't confirm whether ${name} runs: docker did not answer. ${what}`);
    if (app.after === null) return end('bad', `Your changes are saved, but ${name} is not running. ${what}`);
    if (app.after === app.before) return end('bad', `Your changes are saved, but ${name} still runs with the old ones. ${what}`);
    return end('unsure', `Your changes are saved. ${name} runs, but can't confirm that it uses them. ${what}`);
  };

  if (use.passed) return end('unsure', `Your changes are saved. The manager stopped before it had used them all, and ${name} was worked on since, so nothing more was done. Can't confirm that ${name} uses them all. Restart ${name} to use them.`);
  if (built && 'failed' in built) {
    if (before.ran && !underOff) return byContainer(`The build failed: ${built.failed}.`);
    return end('bad', `Your changes are saved, but the build they need failed: ${built.failed}. ${name} does not use all of them before a build works.`);
  }
  if (use.unrecorded !== undefined) return byContainer(`The next step could not be recorded: ${use.unrecorded}.`);
  if (use.refused !== undefined) return end('bad', `Your changes are saved, but ${name} was not ${did}: ${use.refused}.`);
  if (!started) {
    if (built) return end('good', `Your changes are saved and ${name} was built with them. It ${underOff ? 'is Off, so it was not restarted. It ' : ''}uses them from its next start.`, built);
    if (before.ran && !underOff) return end('good', `Your changes are saved. ${name} needs no restart for them.`);
    const lost = use.lost ?? [];
    const them = lost.length > 0 ? 'any other change' : 'them';
    return end('good', `Your changes are saved.${lost.length > 0 ? ` ${lostFilesText(name, lost)}` : ''} ${name} ${underOff ? 'is Off, so it was not restarted. It ' : ''}uses ${them} from its next start.`);
  }
  if ('failed' in started) return byContainer(`The start failed: ${started.failed}.`);

  const { left, doubts, warning, stays } = started;
  // Docker keeps the container of an app that the manager did not build when nothing of its definition changed.
  const kept = before.ran && typeof app.before === 'string' && app.after === app.before;
  const replaced = !kept && (!before.ran || app.renewed === true || (app.before !== undefined && typeof app.after === 'string'));
  const start = kept ? `Your changes are saved, but ${name} was not restarted, and` : replaced ? `Your changes are saved and ${name} was ${did}, but` : 'Your changes are saved, but';
  const it = kept || replaced ? 'it' : name;
  const uses = replaced ? `Your changes are saved and ${name} was ${did} with them` : `Your changes are saved and ${name} uses them`;
  const open = use.open === undefined ? '' : ` Can't confirm that it runs normally: ${use.open}.`;
  if (left.length > 0) {
    const rest = doubts.length > 0 ? ` Can't confirm that ${it} uses the rest: ${doubts.join('; ')}.` : '';
    return end('bad', `${start} not everything is in use: ${left.join('; ')}.${rest}${open}${warning ? ` ${asSentence(warning)}` : ''}`);
  }
  if (doubts.length > 0) return end('unsure', `${start} can't confirm that ${it} uses them all: ${doubts.join('; ')}.${open}`, { warning });
  if (use.open !== undefined) return end('unsure', `${uses}, but can't confirm that it runs normally: ${use.open}.`, { warning });
  const site = !use.site ? '' : use.site === 'off' ? ' Its dev site is off.' : ` The address of its dev site is ${use.site.on}.`;
  return end('good', `${uses}.${kept ? ' It did not need a restart.' : ''}${site}`, { online: true, warning, stays });
}

/** An error as the end of a sentence behind "Your changes are saved": cleaned, on one line, and without the words of a refusal that nothing was changed. */
export function reasonOf(botId: string, err: unknown): string {
  return containerManager.cleanNow(botId, err instanceof Error ? err.message : String(err ?? 'unknown error'))
    .replace(/^Error: /, '').replace(/(?:,? so|,? and|[;,.])? nothing was (?:changed|saved|written)(?=[.;:,]|$)/gi, '')
    .replace(/\s*[\r\n]+\s*/g, ' ').trim().replace(/\.+$/, '');
}

// ─── The save ───

/** Stores the changes of one request, or none of them. Answers as soon as the last store is written; the work goes on by itself. */
export async function saveChanges(botId: string, given: unknown): Promise<SaveAnswer> {
  try {
    const changes = readChanges(given);
    const answers: Answers = {};
    return await inTurn(botId, changes, answers, undefined, (judged): SaveAnswer | Promise<SaveAnswer> => {
      refuseUnasked(judged);
      if (!judged.begins) return { status: 200, body: { success: true, need: 'none', saved: namesOf({ ...changes, secrets: judged.secrets }) } };
      return beginSave(botId, answers, judged);
    });
  } catch (err) {
    if (err instanceof RefusedChanges) return err.refusal;
    throw err;
  }
}

/** Opens the chain and takes the bot's lock in the turn in which the changes were judged. */
function beginSave(botId: string, answers: Answers, { changes, facts, after: stored }: Judged): Promise<SaveAnswer> {
  const typed = secretsOf(changes, stored);
  const errorOf = (err: unknown) => containerManager.errorText(err, text => containerManager.cleanNow(botId, text, typed)).replace(/\.+$/, '');
  const rec: ChainRecord = {
    id: uuidv4(), kind: KIND, step: 'save', startedAt: new Date().toISOString(), before: { state: facts.state, ran: facts.app !== null },
    ...(changes.request ? { request: changes.request } : {}),
  };
  let open: string | null;
  try {
    open = containerManager.openChainIf(botId, rec);
  } catch (err) {
    return Promise.resolve({ status: 500, body: { success: false, error: `Nothing was saved: ${errorOf(err)}.` } });
  }
  if (open) return Promise.resolve({ status: 409, body: { success: false, error: open } });

  return new Promise((answer) => {
    const tellWindows = () => { if (containerManager.getBot(botId)) containerManager.broadcastBotUpdated(botId); };
    // The first answer counts, so what follows the store cannot change it.
    const unknown = (why: string) => answer({ status: 500, body: { success: false, error: `Can't confirm which of your changes are saved: ${why}.` } });
    containerManager.runChain(botId, rec, 'person', async () => {
      containerManager.hideInOp(botId, typed);
      logCollectors.get(botId).step('save');
      const { use, next, fetch, ...told } = await store(botId, rec, changes, answers);
      answer(told);
      tellWindows();
      if (!next || next.step === 'saved') return endOf(use);
      logCollectors.get(botId).closeStep('done', 'save');
      // The answer is on its way before the use asks docker.
      await new Promise(resolve => setImmediate(resolve));
      return putIntoUse(botId, next, use, fetch);
    }).then(({ error }) => unknown(errorOf(error ?? 'unknown error')), (err) => {
      console.error(`[Error] ${botId}: the save of its changes stopped: ${errorOf(err)}`);
      unknown(errorOf(err));
    }).finally(tellWindows);
  });
}

/** Whether a bot that stood so has to be ordered to Running before its start. Never decided by how it stands now: this work can be what stopped it. */
const needsOrder = ({ state, ran }: ChainRecord['before']): boolean => state === 'off' || (state === 'maintenance' && !ran);

/** What the chain does after the store. */
function nextStep({ need, starts, commit }: SaveNeeds, before: ChainRecord['before']): Pick<ChainRecord, 'step' | 'commit' | 'orderedAt'> {
  if (need === 'none') return { step: 'saved' };
  if (need === 'build') return { step: starts ? 'build' : 'build-only', ...(commit ? { commit } : {}) };
  return { step: 'start', ...(needsOrder(before) ? { orderedAt: new Date().toISOString() } : {}) };
}

/** `next`: the chain as the last store left it, absent when nothing or a part is saved. `fetch`: the build needs the newest code of a changed source. */
interface Stored extends SaveAnswer { use: Use; next?: ChainRecord; fetch: boolean }

/** The first step of the work. The stores can have changed since the chain was opened, so everything is judged once more, in the turn that writes. */
async function store(botId: string, rec: ChainRecord, changes: BotChanges, answers: Answers): Promise<Stored> {
  const useOf = (name: string, stores: Use['stores']): Use => ({ name, before: rec.before, stores, app: {} });
  try {
    return await inTurn(botId, changes, answers, rec.id, (judged): Stored => {
      refuseUnasked(judged);
      const { needs, after, secrets } = judged;
      const { displayName, tokenVarName } = after.instance;
      const { step, ...patch } = nextStep(needs, rec.before);
      const end = containerManager.storeChanges(botId, rec.id, step, toStore(judged), patch);
      if (end.why !== undefined) {
        const refused = refusedSave(judged, end);
        const error = containerManager.cleanNow(botId, refused.error);
        return { status: 500, body: { success: false, ...refused, error }, use: useOf(displayName, { refused: error }), fetch: false };
      }
      const { missing } = envManager.hasRequiredEnvVars(botId, tokenVarName);
      return {
        status: 200,
        body: { success: true, opId: rec.id, need: needs.need, starts: needs.starts, saved: namesOf({ ...changes, secrets }), missing },
        use: { ...useOf(displayName, 'all'), lost: filesLost(after) }, next: { ...rec, step, ...patch }, fetch: needs.because.includes('source'),
      };
    });
  } catch (err) {
    if (!(err instanceof RefusedChanges)) throw err;
    return { ...err.refusal, use: useOf('', { refused: err.refusal.body.error }), fetch: false };
  }
}

// ─── The use ───

const stateNow = (botId: string) => containerManager.getBot(botId)?.maintenance?.state ?? 'running';

/** The app's container: null for none, undefined when docker did not answer. */
export async function appOf(botId: string): Promise<string | null | undefined> {
  const bot = containerManager.getBot(botId);
  return bot ? containerManager.runningAppContainer(bot) : undefined;
}

/** A sentence of a start that cannot confirm something, as the reason alone. */
export const doubtOf = (sentence: string): string => sentence.replace(/^can't confirm .*?: /, '').replace(/\.+$/, '');

/** The warning of a start without the sentences that the outcome tells itself. */
export function warningBeside(warning: string | undefined, told: string[]): string | undefined {
  return told.reduce((text, sentence) => text.split(sentence).join(''), warning ?? '').split('; ').map(part => part.trim()).filter(Boolean).join('; ') || undefined;
}

/** Why a start did not see an app with the settings files it had to deliver; null when a file that it left out is the reason. */
export function unseenWhy({ filesUnseen, notApplied }: LaneResult): string | null {
  if (!filesUnseen) return null;
  if (filesUnseen === 'silent') return 'docker did not answer';
  if (filesUnseen === 'none') return 'docker showed no running container of it when the start ended';
  if (notApplied?.length) return null;
  return filesUnseen === 'same' ? 'docker still showed the container from before when the start ended' : 'not every settings file was delivered';
}

/** Builds and starts what the step of the chain says, and tells how it ended. The changes are stored, so an error that is thrown here is a failed build or start. */
async function putIntoUse(botId: string, rec: ChainRecord, use: Use, fetch = false): Promise<LaneResult> {
  const log = logCollectors.get(botId);
  const starts = rec.step !== 'build-only';
  let { commit, orderedAt } = rec;
  let began: 'built' | 'started' = 'started';
  try {
    const siteBefore = rec.resumed ? undefined : containerManager.deployedSite(botId);
    const orders = starts && needsOrder(rec.before) && stateNow(botId) !== 'running';
    const startSteps = [...(orders ? ['ready'] : []), ...(starts ? ['start'] : [])];
    containerManager.listSteps(botId, [...(rec.step === 'start' ? [] : ['fetch', 'build']), ...startSteps], 'waiting', { start: use.before.ran ? 'Restarting' : 'Starting' });
    // After a cut at the start a container that runs can be the one that the first run made.
    const now = await appOf(botId);
    if (!rec.resumed || rec.step !== 'start' || now === null) use.app.before = now;

    if (rec.step !== 'start') {
      began = 'built';
      const built = await containerManager.buildBotInOp(botId, KIND, { commit, keepImage: true, requireFetch: fetch, forStart: starts });
      use.built = built.success ? { warning: built.warning } : { failed: reasonOf(botId, built.error) };
      if (!built.success || !starts) return await ended(botId, use);
      log.closeStep('done', 'build');
      began = 'started';
      commit = built.commit;
      orderedAt = orders ? new Date().toISOString() : undefined;
      try {
        containerManager.chainStepMarked(botId, rec.id, 'start', { commit, orderedAt });
      } catch (err) {
        use.unrecorded = reasonOf(botId, err);
        return await ended(botId, use);
      }
    }

    const started = await containerManager.startBotInOp(botId, KIND, { commit, ...(orders ? { order: orderedAt } : {}) });
    if (started.order && 'refused' in started.order) use.refused = reasonOf(botId, started.order.refused);
    else if (!started.success) use.started = { failed: reasonOf(botId, started.error) };
    else {
      if (started.order) use.open = reasonOf(botId, started.order.open);
      use.app.after = await appOf(botId);
      noteRenewed(botId, use);
      const silent = use.app.after === undefined;
      // Docker can have kept the container of such an app, so what ran last is not known.
      const gone = use.app.after === null && use.before.ran && !use.app.renewed;
      if (silent || gone) containerManager.markUnconfirmed(botId);
      const doubts = [...(started.unconfirmed ?? []).map(doubtOf), unseenWhy(started), silent ? 'docker did not answer' : gone && started.filesUnseen !== 'none' ? 'docker showed no running container of it' : null].filter((why): why is string => why !== null);
      const told = [...(started.listed ?? []), ...(started.unconfirmed ?? [])];
      const builtWarning = use.built && 'warning' in use.built ? use.built.warning : undefined;
      const warningOf = (warning: string | undefined) => [builtWarning, warningBeside(warning, told)].filter(Boolean).join('; ') || undefined;
      use.started = {
        left: (started.notApplied ?? []).map(entry => reasonOf(botId, entry)), doubts: [...new Set(doubts)].map(doubt => reasonOf(botId, doubt)),
        warning: warningOf(started.warning), ...(started.stays ? { stays: { besides: warningOf(started.stays.besides) } } : {}),
      };
      const siteNow = containerManager.deployedSite(botId);
      if (siteBefore !== undefined && siteNow !== undefined && siteNow !== siteBefore) use.site = siteNow === null ? 'off' : { on: siteNow };
      if (rec.resumed) noteOpenOrder(botId, use);
      log.closeStep('done');
      return endOf(use);
    }
  } catch (err) {
    console.error(`[Error] ${botId}: the ${WORD} stopped on an unexpected error: ${reasonOf(botId, err)}`);
    use[began] = { failed: reasonOf(botId, err) };
  }
  return ended(botId, use);
}

/** endOf after a look at the app, which tells whether the bot still runs. */
async function ended(botId: string, use: Use): Promise<LaneResult> {
  use.app.after = await appOf(botId);
  return endOf(use);
}

function noteRenewed(botId: string, use: Use): void {
  const bot = containerManager.getBot(botId);
  use.app.renewed = !!bot && containerManager.appIsBuilt(bot);
}

/** Notes that the order Running which the first run gave is not settled. No second one is given: the check of the states ends it. */
function noteOpenOrder(botId: string, use: Use): void {
  const order = containerManager.getBot(botId)?.maintenance;
  if (needsOrder(use.before) && order?.state === 'running' && !order.settled) use.open = 'its change to the State Running has not ended yet, and the manager goes on with that by itself';
}

// ─── After a cut ───

/** Which stores were written cannot be known, so nothing is used. Settings that stand apart are brought in line, and a bot that may run gets the mark. */
async function endCutSave(botId: string, rec: ChainRecord): Promise<LaneResult> {
  const bot = containerManager.getBot(botId);
  const mark = !bot || await containerManager.runningAppContainer(bot) !== null;
  const nothing = { composeKeys: [], record: () => {}, mark };
  const first = containerManager.storeChanges(botId, rec.id, 'save', inLine(botId, mark) ?? nothing).why;
  // A setting that a compose file still has stays on the record, so that the next save takes it out of both.
  const second = first !== undefined && mark ? containerManager.storeChanges(botId, rec.id, 'save', nothing).why : undefined;
  if (second !== undefined) containerManager.rememberMark(botId);
  if (first !== undefined) console.error(`[Error] ${botId}: a save was cut, and its settings could not be brought in line; the next save tries again: ${[first, second].filter(Boolean).join('; ')}`);
  return endOf({ name: bot?.displayName ?? botId, before: rec.before, stores: 'unknown', app: {} });
}

/** Whether the version in place is another one than the chain builds, so that somebody built since. A version that docker does not name decides nothing. */
export async function anotherVersion(botId: string, { commit }: ChainRecord): Promise<boolean> {
  const bot = containerManager.getBot(botId);
  if (!commit || !bot) return false;
  const place = await containerManager.versionInPlace(botId, bot.sanitizedName);
  return 'commit' in place && place.commit !== commit;
}

/** Everything is stored: goes on from the step that the cut left, unless the bot was worked on since. */
async function goOn(botId: string, rec: ChainRecord): Promise<LaneResult> {
  const stores = containerManager.storesOf(botId);
  const use: Use = { name: stores?.instance.displayName ?? botId, before: rec.before, stores: 'all', lost: stores ? filesLost(stores) : [], app: {} };
  // Which texts the person typed is not known any more, so a build shows none of the stored ones.
  containerManager.hideInOp(botId, (stores?.files ?? []).map(f => f.body));
  containerManager.listSteps(botId, ['save', ...(rec.step === 'start' && rec.commit ? ['fetch', 'build'] : [])], 'done');
  if (rec.step === 'saved') return endOf(use);
  if (workedSince(botId, rec) || await anotherVersion(botId, rec)) return endOf({ ...use, passed: true });
  if (rec.step === 'start' && await startHadEnded(botId, rec)) {
    containerManager.listSteps(botId, ['start'], 'done', { start: rec.before.ran ? 'Restarting' : 'Starting' });
    use.started = { left: [], doubts: [] };
    noteRenewed(botId, use);
    noteOpenOrder(botId, use);
    return endOf(use);
  }
  containerManager.noteResumed(botId, WORD);
  return putIntoUse(botId, rec, use);
}

/** Only a start that ended well takes the mark away, so an app that runs without one was started with the changes. */
async function startHadEnded(botId: string, rec: ChainRecord): Promise<boolean> {
  const app = await appOf(botId);
  const bot = containerManager.getBot(botId);
  return !!bot && typeof app === 'string' && !(needsOrder(rec.before) && stateNow(botId) !== 'running') && !containerManager.isMarked(bot) && !containerManager.filesWait(bot, app);
}

chainRules.set(KIND, {
  word: WORD,
  text: (outcome, name, reason) => (outcome === 'good' ? `Your changes to ${name} are saved.`
    : `Can't confirm which of your last changes to ${name} are saved${reason ? `: ${reason.replace(/\.+$/, '')}` : ''}. Open its settings and save again what is missing.`),
  resume: (botId, rec) => (rec.step === 'save' ? endCutSave(botId, rec) : goOn(botId, rec)),
});
