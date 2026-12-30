/**
 * The work of a save: one chain that stores every change of a request, and what the manager's start makes of one that a
 * restart cut. Its rule is set when this module loads.
 */
import { v4 as uuidv4 } from 'uuid';
import { logCollectors } from '../build/logCollector';
import * as containerManager from '../docker/containerManager';
import type { LaneResult } from '../docker/containerManager';
import * as envManager from '../env/manager';
import type { ChainRecord } from '../types';
import { chainRules } from './chain';
import type { SaveNeeds } from './changeNeeds';
import { Answers, BotChanges, filesLost, inLine, inTurn, Judged, lostFilesText, NamedChanges, namesOf, readChanges, Refusal, RefusedChanges, refusedSave, refuseUnasked, secretsOf, toStore } from './changes';

const KIND = 'changes';

/** What the route answers. \`opId\`: the id of the work, absent when nothing was sent and nothing waits. */
export interface SaveAnswer {
  status: number;
  body: Refusal['body'] | { success: false; error: string; saved?: NamedChanges; notSaved?: NamedChanges }
    | { success: true; opId?: string; need: SaveNeeds['need']; starts?: boolean; saved: NamedChanges; missing?: string[] };
}

// ─── The texts ───

/** `app`: whether the bot's app ran when the save began, and under which order. `lost`: the settings files that are on and do not decrypt. */
function savedText(name: string, app: 'runs' | 'runs under Off' | 'stopped', build: boolean, restart: boolean, lost: string[]): string {
  if (app === 'runs' && !build && !restart) return `Your changes are saved. ${name} needs no restart for them.`;
  const saved = `Your changes are saved.${lost.length > 0 ? ` ${lostFilesText(name, lost)}` : ''}`;
  const them = lost.length > 0 ? 'any other change' : 'them';
  if (app === 'runs under Off') return `${saved} ${name} is Off, so it was not restarted. It uses ${them} ${build ? 'only after it is built again and started' : 'from its next start'}.`;
  if (app === 'stopped') return `${saved} ${name} uses ${them} ${build ? 'only after it is built again and started' : 'from its next start'}.`;
  return `${saved} ${name} uses ${them} ${build ? 'only after it is built again and restarted' : 'after its next restart'}.`;
}

const appOf = ({ state, ran }: ChainRecord['before']) => (!ran ? 'stopped' : state === 'off' ? 'runs under Off' : 'runs');

const cutText = (name: string): string =>
  `Can't confirm which of your last changes to ${name} are saved: the manager stopped while it saved them. Open its settings and save again what is missing.`;

// ─── The save ───

/** Stores the changes of one request, or none of them. Answers as soon as the last store is written; the work ends by itself. */
export async function saveChanges(botId: string, given: unknown): Promise<SaveAnswer> {
  try {
    const changes = readChanges(given);
    const answers: Answers = {};
    return await inTurn(botId, changes, answers, undefined, (judged): SaveAnswer | Promise<SaveAnswer> => {
      refuseUnasked(judged);
      if (!judged.begins) return { status: 200, body: { success: true, need: 'none', saved: namesOf(changes) } };
      return beginSave(botId, answers, judged);
    });
  } catch (err) {
    if (err instanceof RefusedChanges) return err.refusal;
    throw err;
  }
}

/** Opens the chain and takes the bot's lock in the turn in which the changes were judged. */
function beginSave(botId: string, answers: Answers, { changes, facts }: Judged): Promise<SaveAnswer> {
  const typed = secretsOf(changes);
  const reasonOf = (err: unknown) => containerManager.errorText(err, text => containerManager.cleanNow(botId, text, typed)).replace(/\.+$/, '');
  const rec: ChainRecord = {
    id: uuidv4(), kind: KIND, step: 'save', startedAt: new Date().toISOString(), before: { state: facts.state, ran: facts.app !== null },
    ...(changes.request ? { request: changes.request } : {}),
  };
  let open: string | null;
  try {
    open = containerManager.openChainIf(botId, rec);
  } catch (err) {
    return Promise.resolve({ status: 500, body: { success: false, error: `Nothing was saved: ${reasonOf(err)}.` } });
  }
  if (open) return Promise.resolve({ status: 409, body: { success: false, error: open } });

  return new Promise((answer) => {
    const tellWindows = () => { if (containerManager.getBot(botId)) containerManager.broadcastBotUpdated(botId); };
    // The first answer counts, so what follows the store cannot change it.
    const unknown = (why: string) => answer({ status: 500, body: { success: false, error: `Can't confirm which of your changes are saved: ${why}.` } });
    containerManager.runChain(botId, rec, 'person', async () => {
      containerManager.hideInOp(botId, typed);
      logCollectors.get(botId).step('save');
      const { result, ...told } = await store(botId, rec, changes, answers);
      answer(told);
      tellWindows();
      return result;
    }).then(({ error }) => unknown(reasonOf(error ?? 'unknown error')), (err) => {
      console.error(`[Error] ${botId}: the save of its changes stopped: ${reasonOf(err)}`);
      unknown(reasonOf(err));
    }).finally(tellWindows);
  });
}

/** The first step of the work. The stores can have changed since the chain was opened, so everything is judged once more, in the turn that writes. */
async function store(botId: string, rec: ChainRecord, changes: BotChanges, answers: Answers): Promise<SaveAnswer & { result: LaneResult }> {
  try {
    return await inTurn(botId, changes, answers, rec.id, (judged) => {
      refuseUnasked(judged);
      const { needs, after } = judged;
      const end = containerManager.storeChanges(botId, rec.id, 'saved', toStore(judged));
      if (end.why !== undefined) {
        const refused = refusedSave(judged, end);
        const error = containerManager.cleanNow(botId, refused.error);
        return { status: 500, body: { success: false, ...refused, error }, result: { success: false, error, text: error } };
      }
      const { missing } = envManager.hasRequiredEnvVars(botId, after.instance.tokenVarName);
      return {
        status: 200,
        body: { success: true, opId: rec.id, need: needs.need, starts: needs.starts, saved: namesOf(changes), missing },
        result: { success: true, text: savedText(after.instance.displayName, appOf(rec.before), needs.need === 'build', needs.need !== 'none', filesLost(after)) },
      };
    });
  } catch (err) {
    if (!(err instanceof RefusedChanges)) throw err;
    const { error } = err.refusal.body;
    return { ...err.refusal, result: { success: false, error, text: error } };
  }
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
  const text = cutText(bot?.displayName ?? botId);
  return { success: false, unsure: true, error: text, text };
}

/** Everything is stored, and only the end of the work is missing. */
async function endStoredSave(botId: string, { before }: ChainRecord): Promise<LaneResult> {
  const reasons = await containerManager.buildReasonsOf(botId);
  const stores = containerManager.storesOf(botId);
  const bot = stores?.instance;
  const startBuilds = !!bot && !before.ran && await containerManager.nextStartBuilds(bot);
  return { success: true, text: savedText(bot?.displayName ?? botId, appOf(before), reasons.length > 0 && !startBuilds, containerManager.isMarked(bot), stores ? filesLost(stores) : []) };
}

chainRules.set(KIND, {
  word: 'use of the saved changes',
  text: (outcome, name, reason) => (outcome === 'good' ? `Your changes to ${name} are saved.`
    : `Can't confirm which of your last changes to ${name} are saved${reason ? `: ${reason.replace(/\.+$/, '')}` : ''}. Open its settings and save again what is missing.`),
  resume: (botId, rec) => (rec.step === 'save' ? endCutSave(botId, rec) : endStoredSave(botId, rec)),
});
