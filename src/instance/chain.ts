/**
 * A chain: a work of several steps whose record stands on the bot from its first step to its end, so that a restart of
 * the manager can go on with it. Its kinds are the rules in chainRules.
 */
import * as containerManager from '../docker/containerManager';
import type { LaneResult } from '../docker/containerManager';
import type { ChainRecord, InstanceConfig, WorkOutcome } from '../types';
import { readWorkLog } from './work';

export interface ChainRule {
  /** Names the work in a sentence: "The restore of X was cut off". */
  word: string;
  /** The sentence of the outcome. `reason`: the cleaned error. */
  text(outcome: WorkOutcome, name: string, reason?: string): string;
  /** Goes on with a chain that a restart of the manager cut. Runs under the bot's lock, once per chain; the step of the record may have begun, ended or neither. */
  resume(botId: string, rec: ChainRecord): Promise<LaneResult>;
}

export const chainRules = new Map<string, ChainRule>();

/** What a work of this kind is called: a kind without a rule by its own name. */
export function chainWord(kind: string): string {
  return chainRules.get(kind)?.word ?? kind;
}

/** The refusal for a bot that the operation `op` holds; each caller puts its own ending behind it. */
export function beingWorkedOn(name: string, op: string): string {
  return `${name} is being worked on (${chainWord(op)}).`;
}

export function chainOpenText(rec: ChainRecord): string {
  return `Its ${chainWord(rec.kind)} has not ended. Wait for it; when nothing works on this bot, a restart of the manager goes on with it or ends it; nothing was changed`;
}

/** Why another work may not begin while a chain is open; null with none, or for the chain whose id is `own`. */
export function chainRefusal(inst: InstanceConfig, own?: string): string | null {
  return inst.chain && inst.chain.id !== own ? chainOpenText(inst.chain) : null;
}

/** Whether a chain that nobody runs can still be handed to its rule. One with a log file has ended, also when that file does not read. */
export function chainWaits(botId: string, rec: ChainRecord): boolean {
  return !rec.resumed && chainRules.has(rec.kind) && 'missing' in readWorkLog(botId, rec.id);
}

/**
 * Hands each cut chain to its rule. Runs at the manager's start between resumeLanes and settleCutWork: `resumed` is saved
 * first, so no chain is handed over twice, and every bot's lock is taken before this returns. The chain of a busy bot
 * waits for the next start.
 */
export function resumeChains(): void {
  const cut = (containerManager.listedBots() ?? []).filter(bot => bot.chain && chainWaits(bot.id, bot.chain) && !containerManager.isBotBusy(bot.id));
  if (cut.length === 0) return;
  try {
    containerManager.markChainsResumed(cut.map(bot => bot.id));
  } catch (err) {
    console.error(`[Init] It could not be recorded that the cut works of several steps go on, so none does: ${errText(err)}`);
    return;
  }
  for (const { id, chain } of cut) {
    const rec: ChainRecord = { ...chain!, resumed: true };
    containerManager.runChain(id, rec, containerManager.cutWorkBy(id, rec.id), () => chainRules.get(rec.kind)!.resume(id, rec))
      .catch(err => console.error(`[Init] ${id}: the ${chainWord(rec.kind)} that a restart of the manager cut was taken up and failed: ${errText(err)}`));
  }
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
