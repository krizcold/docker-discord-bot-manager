/**
 * A restore as one work. Asked for on a bot in any State, it checks the backup while the bot still runs, orders Off where
 * that is needed, replaces the data with the parts of fleetBackup, and gives the bot back the State it had. The restore of
 * the Database screen is a work of the same kind, in which the bot gets no order. The rule is set when this module loads.
 */
import { v4 as uuidv4 } from 'uuid';
import { logCollectors } from '../build/logCollector';
import * as containerManager from '../docker/containerManager';
import type { LaneResult } from '../docker/containerManager';
import type { ChainBefore, ChainRecord, InstanceConfig } from '../types';
import { parseDumpName } from './backupFiles';
import { beingWorkedOn, chainRefusal, chainRules, reasonOf } from './chain';
import * as dbLogin from './dbLogin';
import * as fleetBackup from './fleetBackup';
import type { PreparedRestore, RestoreAdmission, RestoreChoices, RestoreResult, RestoreRun } from './fleetBackup';
import { claimFleetBackupBusy, isFleetBackupBusy, releaseFleetBackupBusy } from './fleetBackupGuards';
import * as maintenance from './maintenance';
import { asSentence, cutOff } from './work';

const KIND = 'restore';

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const nameOf = (botId: string): string => containerManager.getBot(botId)?.displayName || botId;
const tellWindows = (botId: string): void => { if (containerManager.getBot(botId)) containerManager.broadcastBotUpdated(botId); };

// ─── The texts ───

const STAMP = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/;
const two = (n: number): string => String(n).padStart(2, '0');

/** The backup by its time in the manager's zone: the counts file's, else that of the name. */
function backupText({ file, meta }: Pick<RestoreAdmission, 'file' | 'meta'>): string {
  const named = STAMP.exec(file);
  const at = meta?.takenAt ?? parseDumpName(file).stamp ?? (named ? Date.parse(`${named[1]}T${named[2]}:${named[3]}:${named[4]}.${named[5]}Z`) : NaN);
  if (!Number.isFinite(at)) return `the backup ${file}`;
  const t = new Date(at);
  return `the backup of ${t.getFullYear()}-${two(t.getMonth() + 1)}-${two(t.getDate())} ${two(t.getHours())}:${two(t.getMinutes())}`;
}

/** A reason in the middle of a sentence. Only these words lose their capital: a reason can begin with a name. */
function innerReason(botId: string, text: string): string {
  const reason = reasonOf(botId, text.replace(/ \(nothing was changed\)/g, ''));
  return /^(?:The|An?|Could|Docker|Operation|Pre-restore|This|Its|It|No|Another)\b/.test(reason) ? reason.charAt(0).toLowerCase() + reason.slice(1) : reason;
}

/** The file of a work cuts a longer line. */
const LINE_CHARS = 1000;
/** A text for the work's log, in lines that its file keeps whole. */
function logText(botId: string, text: string, type: 'info' | 'warning' | 'error'): void {
  let line = '[Restore] ';
  // Cleaned whole: a secret that is cut in two is found in neither line.
  for (const sentence of containerManager.cleanNow(botId, text).split(/(?<=[.;:]) /)) {
    if (line.length + sentence.length > LINE_CHARS && line !== '[Restore] ') {
      logCollectors.get(botId).addLog(line.trimEnd(), type);
      line = '';
    }
    line += `${sentence} `;
  }
  logCollectors.get(botId).addLog(line.trimEnd(), type);
}

// ─── How a restore ended ───

/** `thrown`: the message of an exception that ended it, with what the restore left. */
type End = { result: RestoreResult } | { thrown: string };
/** How the order back ended. `runs`: what docker says of the app. */
type Back = { settled: true; warning?: string; stays?: string } | { settled: false; why: string; runs: boolean | null };

/**
 * What the database holds: the old data, the whole backup, the backup with something left open, or an unknown part of it.
 * The step on the record proves the whole one, since the save that cleared the notice wrote it.
 */
function dataOf(run: RestoreRun): 'old' | 'back' | 'open' | 'part' {
  if (!run.dropped) return 'old';
  const inst = containerManager.getBot(run.instance.id);
  if (inst?.chain?.id === run.chain && inst?.chain?.step === 'return' && !inst.fleetRestoreError) return 'back';
  return run.steps.restored ? 'open' : 'part';
}

function outcomeOf(run: RestoreRun, end: End, back: Back | null, before: ChainBefore): LaneResult {
  const botId = run.instance.id;
  const name = nameOf(botId);
  const backup = backupText(run);
  const told = (text: string, more: Partial<LaneResult> = {}): LaneResult => ({ success: false, error: text, text, ...more });
  if ('result' in end && end.result.confirm) return told(`${name} was not restored yet: the manager has a question first.`);
  const data = dataOf(run);
  const why = () => innerReason(botId, (run.why ?? ('result' in end ? end.result.error : end.thrown) ?? 'unknown error').split(`he dump ${run.file}`).join(backup.slice(1)));
  if (data === 'old') return told(`${name} was not restored: ${why()}.`);
  if (data === 'part') return told(`${name} could not be restored: ${why()}.`);
  if (data === 'open') return told(`T${backup.slice(1)} was put back into ${name}, but ${why()}.`);

  const text = `${name} is back to ${backup}.`;
  const left = 'result' in end ? end.result.warning : `the manager met an unexpected error after the data was restored: ${end.thrown}`;
  const warningOf = (...parts: Array<string | undefined>) => parts.filter(Boolean).join('; ') || undefined;
  if (!back) return { success: true, text, warning: left };
  if (back.settled) {
    return {
      success: true, text, warning: warningOf(left, back.warning, back.stays), ...(back.stays ? { stays: { besides: warningOf(left, back.warning) } } : {}),
      ...(before.state === 'running' && before.ran ? { online: true as const } : {}),
    };
  }
  const started = before.state === 'running' && before.ran;
  const reason = innerReason(botId, back.why);
  if (back.runs === false || (back.runs === true && !started)) {
    // The end of a work adds no warning to a bad outcome.
    return told(`${name} is back to ${backup}, but it could not be ${started ? 'started' : 'put back as it was'}: ${reason}.${left ? ` ${asSentence(left)}` : ''}`);
  }
  const doubt = !started ? `that it was put back as it was: ${reason}` : back.runs === null ? 'that it runs: docker did not answer' : `that it runs normally: ${reason}`;
  return told(`${text} Can't confirm ${doubt}.`, { unsure: true, warning: left });
}

/** The long text of the restore, which the outcome leaves out, as lines of the work. */
function logEnd(botId: string, end: End): void {
  if ('thrown' in end) return logText(botId, `The restore met an unexpected error: ${end.thrown}`, 'error');
  const { error, warning, confirm } = end.result;
  if (error) logText(botId, error, confirm ? 'warning' : 'error');
  if (confirm) logText(botId, confirm.text, 'warning');
  if (warning) logText(botId, asSentence(warning), 'warning');
}

// ─── The record ───

const recordOf = (file: string, before: ChainBefore, request?: string): ChainRecord => ({
  id: uuidv4(), kind: KIND, step: 'check', startedAt: new Date().toISOString(), before, ...(request ? { request } : {}), restore: { file },
});

/** Saves the record of a restore that begins. What refuses it, else null. */
function open(botId: string, rec: ChainRecord): { status: 409 | 500; error: string } | null {
  try {
    const other = containerManager.openChainIf(botId, rec);
    return other ? { status: 409, error: other } : null;
  } catch (err) {
    const why = containerManager.errorText(err, text => containerManager.cleanNow(botId, text)).replace(/\.+$/, '');
    return { status: 500, error: `The restore could not be recorded, so nothing was changed: ${why}` };
  }
}

// ─── The restore as one request ───

export interface RestoreAnswer { status: number; body: { success: true; opId: string } | { success: false; error: string } }
const no = (status: number, error: string): RestoreAnswer => ({ status, body: { success: false, error } });

/** Checks what the records say of a restore and begins it. Answers before anything is stopped; the work goes on by itself. */
export async function beginRestore(botId: string, file: string, request?: string): Promise<RestoreAnswer> {
  const gone = () => {
    const { status, error } = containerManager.noBot();
    return no(status, error);
  };
  const asked = containerManager.getBot(botId);
  if (!asked) return gone();
  const working = () => {
    const op = containerManager.isBotBusy(botId);
    return op ? no(409, `${beingWorkedOn(nameOf(botId), op)} Nothing was changed.`) : null;
  };
  // A stop that ends while docker is asked would leave `ran` older than the stop.
  const atFirst = working();
  if (atFirst) return atFirst;
  const ran = await containerManager.appContainerRunning(botId);
  const db = asked.fleetDb ? await dbLogin.sidecarRunning(asked.fleetDb.containerName) : false;
  if (ran === null || db === null) return no(409, 'Docker did not say whether the bot or its database runs, so nothing was changed; try again in a moment');

  // Nothing is awaited from here to the lock, so nothing can come between a check and the record.
  const inst = containerManager.getBot(botId);
  if (!inst) return gone();
  const now = working();
  if (now) return now;
  const waits = chainRefusal(inst);
  if (waits) return no(409, waits);
  if (isFleetBackupBusy(botId)) return no(409, 'A backup of its database or another work on it is running, so nothing was changed; try again when that has ended');
  const admitted = fleetBackup.admitRestore(botId, file, null);
  if ('end' in admitted) return no(409, containerManager.cleanNow(botId, admitted.end.error ?? 'unknown error'));
  const kind = maintenance.readKind(inst);
  if ('error' in kind) return no(409, kind.error);
  if (kind.kind !== 'database') return no(409, 'The bot does not keep its data in the database that this manager runs for it, so nothing was changed');
  if (inst.fleetRestoreError?.aside) return no(409, 'A new, empty database waits for a backup; restore one on the Database screen.');

  if (!claimFleetBackupBusy(botId)) return no(409, containerManager.SHUTDOWN_REFUSAL);
  const rec = recordOf(file, { state: maintenance.maintenanceOf(inst).state, ran, db }, request);
  const refused = open(botId, rec);
  if (refused) {
    releaseFleetBackupBusy(botId);
    return no(refused.status, refused.error);
  }
  // A backup can take the slot once it is free, so it is given free once.
  let holds = true;
  const freeSlot = () => {
    if (holds) releaseFleetBackupBusy(botId);
    holds = false;
  };
  containerManager.runChain(botId, rec, 'person', () => operate(admitted, rec, freeSlot))
    .catch(err => console.error(`[Error] ${botId}: its restore stopped: ${containerManager.cleanNow(botId, errText(err))}`))
    .finally(() => { freeSlot(); tellWindows(botId); });
  return { status: 200, body: { success: true, opId: rec.id } };
}

/**
 * `message`: of the State that the bot had. `databaseUp`: a database that was down was started for the restore.
 * `appAfterOff`: what docker said of the app at the end of the restore's Off; unset when no Off came to its end.
 */
interface Operation { botId: string; rec: ChainRecord; run: RestoreRun; message: string; databaseUp: boolean; appAfterOff?: boolean | null }

async function operate(admitted: RestoreAdmission, rec: ChainRecord, freeSlot: () => void): Promise<LaneResult> {
  const botId = admitted.instance.id;
  const { before } = rec;
  const log = logCollectors.get(botId);
  const instance = containerManager.getBot(botId) ?? admitted.instance;
  const was = maintenance.maintenanceOf(instance);
  const needsOff = was.state === 'running' || !was.settled || (was.state === 'off' && before.ran);
  const comesBack = before.state === 'running' && before.ran;
  const run = fleetBackup.restoreRun({ ...admitted, instance }, { op: KIND, lane: false, chain: rec.id, choices: {}, leavesDatabase: true, onStep: step => log.step(step) });
  const it: Operation = { botId, rec, run, message: was.message, databaseUp: false };
  log.steps(['check', 'off', 'backup', 'restore', 'return', ...(comesBack ? ['start', 'online'] : [])]);
  log.step('check');

  const end = await restore(it, needsOff);
  logEnd(botId, end);
  const data = dataOf(run);
  const stops = before.db === false && it.databaseUp;
  if (!stops) freeSlot();
  let back: Back | null = null;
  if (run.orderedOff && before.state !== 'off' && (data === 'old' || data === 'back')) {
    if (data === 'old') log.failStep(['return', 'start']);
    log.step('return');
    back = await bringBack(it);
    if (back.settled) {
      log.closeStep('done');
      // After a good restore these are in the outcome.
      const warned = data === 'old' ? [back.warning, back.stays].filter(Boolean).join('; ') : '';
      if (warned) logText(botId, `The order that puts ${nameOf(botId)} back as it was is settled, with a warning: ${warned}`, 'warning');
    } else logText(botId, `The order that puts ${nameOf(botId)} back as it was is not confirmed: ${back.why}`, 'error');
  }
  if (stops) await stopAgain(it, data === 'old' || data === 'back');
  freeSlot();
  return outcomeOf(run, end, back, before);
}

/** The steps from the check to the cleared notice. Whatever ends it, the other bots are free again. */
async function restore(it: Operation, needsOff: boolean): Promise<End> {
  const { botId, run } = it;
  let replaces = false;
  try {
    const checked = await check(it);
    if ('end' in checked) return { result: checked.end };
    if (needsOff) {
      if (containerManager.isShuttingDown()) return { result: await fleetBackup.refuseStopping(run) };
      logCollectors.get(botId).closeStep('done');
      const refused = await takeOffline(it);
      if (refused) return { result: refused };
    }
    const unrecorded = await fleetBackup.beginBackupStep(run);
    if (unrecorded) return { result: unrecorded };
    replaces = true;
    return { result: await fleetBackup.replaceData(run, checked.prepared) };
  } catch (err) {
    const thrown = errText(err);
    run.why ??= thrown;
    // replaceData undid what it could before its exception went on.
    const left = replaces ? '' : await fleetBackup.undoRestore(run).catch(again => `; what the restore had stopped could not be started again (${errText(again)})`);
    return { thrown: `${thrown}${left}` };
  } finally {
    fleetBackup.releaseHeld(run);
  }
}

/** Reads the backup and asks what can be asked while the bot is as it was. */
async function check(it: Operation): Promise<{ end: RestoreResult } | { prepared: PreparedRestore }> {
  const { run } = it;
  const refuse = async (refused: string, detail: string) => ({ end: await fleetBackup.refuseRestore(run, refused, detail) });
  const taken = fleetBackup.holdOthers(run);
  if (taken) return refuse(`The backup ${run.file} was not restored`, taken);
  const asked = await fleetBackup.replacedQuestion(run);
  if (asked) return asked;
  it.databaseUp = true;
  const down = await fleetBackup.databaseUp(run);
  if (down) {
    it.databaseUp = false;
    return down;
  }
  // Without this role no login can be blocked, which would show only once the bot is down.
  const role = await dbLogin.ensureManagerDbRole({ container: run.fleetDb.containerName, user: run.fleetDb.user });
  if (!role.ok) {
    const ends = await fleetBackup.databaseEnds(run);
    if (ends) it.databaseUp = false;
    return ends ?? refuse("The manager could not check that it can block the bot's database login, so the restore was refused", role.error);
  }
  const space = fleetBackup.spaceRefusal(run);
  if (space) return refuse('There is too little space for the backup made before a restore, so the restore was refused', space);
  return fleetBackup.readBackup(run);
}

/** Orders Off. What ends the restore there, null once the Off is settled. */
async function takeOffline(it: Operation): Promise<RestoreResult | null> {
  const { botId, rec, run, message } = it;
  const at = new Date().toISOString();
  try {
    containerManager.chainStep(botId, rec.id, 'off', { orderedAt: at });
  } catch (err) {
    return fleetBackup.refuseRestore(run, 'The stop of the bot could not be recorded, so the restore was refused', errText(err));
  }
  logCollectors.get(botId).step('off');
  run.orderedOff = true;
  const order = await maintenance.runOrderInOp(botId, 'off', message, KIND, { at });
  if ('refused' in order) {
    run.orderedOff = false;
    return fleetBackup.refuseRestore(run, 'The bot could not be taken offline, so the restore was refused', order.error);
  }
  it.appAfterOff = order.runs;
  return order.settled ? null : fleetBackup.refuseRestore(run, 'The bot is not confirmed to be offline, so the restore was refused', order.why ?? order.text);
}

/** Gives the bot the State that it had before the Off of this restore: one that did not run is not started. */
async function bringBack({ botId, rec, message }: Operation): Promise<Back> {
  const { state, ran } = rec.before;
  const at = new Date().toISOString();
  const failed = async (why: string): Promise<Back> => ({ settled: false, why, runs: await containerManager.appContainerRunning(botId).catch(() => null) });
  try {
    const closed = containerManager.saveChainIf(botId, rec.id, { orderedAt: at });
    if (closed) return await failed(closed);
  } catch (err) {
    return failed(`the order could not be recorded: ${errText(err)}`);
  }
  try {
    const order = await maintenance.runOrderInOp(botId, state, message, KIND, { at, ...(ran ? {} : { app: 'leave' as const }) });
    if ('refused' in order) return await failed(order.error);
    if (order.settled) return { settled: true, warning: order.warning, stays: order.stays };
    return { settled: false, why: order.why ?? order.text, runs: order.runs ?? null };
  } catch (err) {
    return failed(errText(err));
  }
}

/** Stops the database that was down before, unless something uses it. `whole`: the data is the old one or the whole backup. */
async function stopAgain({ botId, rec, run, appAfterOff }: Operation, whole: boolean): Promise<void> {
  const say = (text: string) => logText(botId, `The database of ${nameOf(botId)} was down before the restore and ${text}`, 'info');
  if (!whole) return say('runs on, because the restore did not end well');
  // A bot that was Off gets no order back, so an app that the restore stopped stays down.
  const now = rec.before.state === 'off' ? appAfterOff : undefined;
  if (rec.before.ran && now === null) return say(`runs on, because docker did not say whether ${nameOf(botId)} still runs`);
  if (rec.before.ran && now !== false) return say(`runs on, because ${nameOf(botId)} ran`);
  // Held until the stop returned, so that none of them starts on a database that goes down.
  const taken = fleetBackup.holdOthers(run);
  try {
    if (taken) return say(`runs on, because another bot can need it: ${taken}`);
    for (const bot of run.sharing.filter(b => b.id !== botId)) {
      const live = run.steps.restarted.includes(bot.id) ? [bot.id] : await containerManager.runningInstanceContainers(bot.id);
      if (live === null) return say(`runs on, because docker did not say whether ${bot.displayName} runs, which uses it too`);
      if (live.length > 0) return say(`runs on, because ${bot.displayName} uses it too`);
    }
    if (await dbLogin.sidecarRunning(run.fleetDb.containerName) === false) return;
    const left = await fleetBackup.stopDatabase(run);
    if (left === null) return;
    say(`could not be stopped again: ${left}`);
    console.error(`[Error] ${botId}: the database that was started for its restore could not be stopped again: ${left}`);
  } catch (err) {
    say(`can still run: ${errText(err)}`);
  } finally {
    fleetBackup.releaseHeld(run);
  }
}

// ─── The restore of the Database screen ───

/**
 * Runs `parts` as the work of a restore that the records admitted, and answers what they answered. Nothing is awaited
 * before the bot's lock is taken. docker is not asked how the bot stands, since no order follows.
 */
export async function restoreAsWork(admitted: RestoreAdmission, choices: RestoreChoices, parts: (run: RestoreRun) => Promise<RestoreResult>): Promise<RestoreResult> {
  const { instance: inst, file } = admitted;
  const botId = inst.id;
  const rec = recordOf(file, { state: maintenance.maintenanceOf(inst).state, ran: inst.status === 'running' });
  const refused = open(botId, rec);
  if (refused) return { success: false, error: refused.error, steps: fleetBackup.noSteps() };
  const told: { result?: RestoreResult; threw?: { err: unknown } } = {};
  const work = await containerManager.runChain(botId, rec, 'person', async () => {
    const log = logCollectors.get(botId);
    log.steps(['check', 'backup', 'restore', 'return']);
    log.step('check');
    const instance: InstanceConfig = containerManager.getBot(botId) ?? inst;
    const run = fleetBackup.restoreRun({ ...admitted, instance }, { op: KIND, lane: false, chain: rec.id, choices, onStep: step => log.step(step) });
    let end: End;
    try {
      told.result = await parts(run);
      end = { result: told.result };
    } catch (err) {
      told.threw = { err };
      end = { thrown: errText(err) };
    }
    logEnd(botId, end);
    return outcomeOf(run, end, null, rec.before);
  }).finally(() => tellWindows(botId));
  if (told.threw) throw told.threw.err;
  return told.result ?? { success: false, error: work.error, steps: fleetBackup.noSteps() };
}

// ─── After a cut ───

const listOf = (names: string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

chainRules.set(KIND, {
  word: 'restore',
  text: (outcome, name, reason) => (outcome === 'good' ? `${name} was restored.` : `Can't confirm how the restore of ${name} ended${reason ? `: ${reason.replace(/\.+$/, '')}` : ''}.`),
  // Nothing is stopped, started, ordered, lifted or cleared: the bot, the others and the database stay as the cut left them.
  resume: async (botId, { restore: of }) => {
    const stopped = [...new Set([...(of?.stopped ?? []), ...(of?.copies ?? [])])].map(nameOf);
    const text = `${cutOff('restore', nameOf(botId)).text}${stopped.length > 0 ? ` It had stopped ${listOf(stopped)} for it.` : ''}`;
    return { success: false, unsure: true, error: text, text };
  },
  keepsNote: true,
});
