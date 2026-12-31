import * as path from 'path';
import {
  BackupAlert, BackupConfigAnswer, BackupFamilyStatus, Bot, ConnectionsAnswer, CutDismissAnswer, FleetBackupStatus, Held, KeptAnswer, KeptOpView, KeptSetView, MemoryAnswer, MigrateView, Outcome, RestoreAnswer,
  MachineLogin, RestorePreview, ReplicaAnswer, ReplicationStatus, SeedView,
  SwitchAnswer, WaitingRepo,
} from './api';

/** A line of the Database screen; error marks an error message. */
export interface DbLine {
  text: string;
  error?: boolean;
}

export interface Badge {
  text: string;
  title: string;
  danger: boolean;
}

export type When = (ms: number) => string;

/** YYYY-MM-DD HH:MM and the zone name, in the given zone (the dbm process's own by default). */
export function timeIn(zone?: string): When {
  const timeZone = zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  return (ms: number) => {
    if (!Number.isFinite(ms)) return 'an unknown time';
    const p = Object.fromEntries(format.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${timeZone}`;
  };
}

const tip = (text: string): DbLine => ({ text });
const err = (text: string): DbLine => ({ text, error: true });

export function stateName(state: string | undefined): string {
  return ({ running: 'Running', maintenance: 'Maintenance', off: 'Off' } as Record<string, string>)[state ?? ''] || 'Running';
}

export function maintenanceBadges(bot: Bot, when: When): Badge[] {
  if (bot.activeOp === 'maintenance') return [];
  const m = bot.maintenance;
  const out: Badge[] = [];
  if (m && !m.settled) out.push({ text: `${stateName(m.state)} not confirmed`, title: m.lastError || '', danger: true });
  else if (m && m.state === 'maintenance') {
    out.push({ text: 'Maintenance', title: `In maintenance since ${when(Date.parse(m.orderedAt ?? ''))}. Message: ${m.message || "the bot's default text"}`, danger: false });
  } else if (m && m.state === 'off') {
    out.push({ text: 'Off', title: `Off since ${when(Date.parse(m.orderedAt ?? ''))}. Choose Running in State to start it.`, danger: false });
  }
  if (bot.maintenanceDrift) {
    out.push({ text: bot.maintenanceDrift.startsWith('The state is Off') ? 'Off, but running' : 'Database login blocked', title: bot.maintenanceDrift, danger: true });
  }
  return out;
}

export function migrateName(to: string | undefined): string {
  return to === 'postgres' ? 'Postgres' : 'JSON files';
}

export function migrateBadges(bot: Bot): Badge[] {
  const rec = bot.migrate;
  if (!rec) return [];
  if (bot.activeOp === 'migrate') {
    const title = `${rec.text || ''} Stop and Delete are refused until the manager finishes the migration or leaves it waiting for you; that lasts as long as the copy runs, plus the retries after it stops answering or is interrupted.`;
    return [{ text: `Migrating to ${migrateName(rec.to)}`, title: title.trim(), danger: false }];
  }
  if (rec.phase === 'waiting') return [{ text: 'Migration waiting', title: rec.text || '', danger: true }];
  return [];
}

export function fleetBackupBadges(fb: FleetBackupStatus | null | undefined): Badge[] {
  if (!fb) return [];
  const families = [fb.main, fb.copy].filter((f): f is BackupFamilyStatus => !!f);
  const dumps = families.map((f) => f.alerts?.dumps).filter((a): a is BackupAlert => !!a);
  const tests = families.map((f) => f.alerts?.test).filter((a): a is BackupAlert => !!a);
  const down = families.map((f) => f.alerts?.down).filter((a): a is BackupAlert => !!a);
  return [
    ...(down.length ? [{ text: 'Database down', title: down.map((a) => a.text).join('\n'), danger: true }] : []),
    ...(dumps.length ? [{ text: 'DB backup failed', title: dumps.map((a) => a.text).join('\n'), danger: false }] : []),
    ...(tests.length ? [{ text: 'DB test restore failed', title: tests.map((a) => a.text).join('\n'), danger: false }] : []),
  ];
}

export function switchDate(iso: string | undefined): string {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'an unknown time';
}

export function switchBadges(bot: Bot): Badge[] {
  const db = bot.fleetDb || {};
  const out: Badge[] = [];
  const b = (text: string, title: string, danger: boolean) => out.push({ text, title, danger });
  const h = db.handover;
  const noAddress = bot.takeBack === true;
  if (h) {
    const machine = h.machine || 'another machine';
    if (h.mode === 'stream' && h.phase === 'waiting') b('Hand-over not finished', bot.noAddress === true
      ? `The hand-over to ${machine} did not finish, and ${machine} has no address for other machines. Hand over again finishes it while ${machine}'s copy streams from this database; Receive a main takes the main back when ${machine}'s copy is not connected; Cancel the hand-over ends it when ${machine}'s copy receives the cancel; if ${machine} is lost for good, press Run the main here again.`
      : 'Press Hand over again, or Cancel the hand-over', true);
    else if (h.mode === 'stream') {
      b('Handed over', !noAddress
        ? `Handed over to ${machine} on ${switchDate(h.at)}. ${db.retiringAt
          ? `A removal of this database began on ${switchDate(db.retiringAt)} and has not finished; until it ends, the manager starts no rebuild of this machine as a copy by itself.`
          : h.rejoinCancelledAt
            ? `The rebuild of this machine as its copy was cancelled on ${switchDate(h.rejoinCancelledAt)}, so the manager starts none by itself. Press Rejoin as a copy to start it.`
            : `This machine rejoins as its copy once ${machine} is the main; last check: ${h.lastCheck || 'not checked yet'}.`}`
        : `Handed over to ${machine}, which has no address for other machines, so this machine does not rejoin it as a copy by itself. ${db.receive
         ? `Its database runs to receive the main back; the hand-over stays recorded until a push from ${machine}'s manager finishes, or until you press Stop receiving and then Run the main here again if ${machine} is lost for good.`
         : `Its database stays stopped. To move the main back, press Receive a main here, then Push the main in ${machine}'s manager.${db.pushBroken ? '' : ` Cancel the hand-over only if ${machine} never took over.`} If ${machine} is lost for good, press Run the main here again.`}`, false);
    } else if (h.phase === 'done') b('Handed over', h.mode === 'push' ? `a push to ${machine}` : 'a backup made for a move', false);
    else b('Hand-over not finished', 'Press Cancel the move; to push again, press Push the main after it', true);
  }
  if (db.receive) b('Receiving', `Waiting for a push until ${switchDate(db.receive.expiresAt)}`, false);
  if (db.replacedBy) b(`Replaced by ${db.replacedBy.machine}`, `${db.replacedBy.machine} replaced this database as the main (generation ${db.replacedBy.generation}).${bot.replacedWays ? ` ${bot.replacedWays}` : ''}`, true);
  if (db.mainConflict) {
    b('Two mains', db.mainConflict.blockError
      ? `This database and ${db.mainConflict.machine} are both mains with the same generation; the bot's login here could not be blocked (${db.mainConflict.blockError}), so bots may still write to this database. Choose one on the Database screen.`
      : `This database and ${db.mainConflict.machine} are both mains with the same generation; the bot's login here is blocked. Choose one on the Database screen.`, true);
  }
  if (db.pushBroken) b('Push not finished', noAddress
    ? `A push replaced this database on or before ${switchDate(db.pushBroken.at)} and did not finish, so the bot cannot run on it. Press Receive a main again so ${h?.machine || 'another machine'} can push again. The dump ${db.pushBroken.safetyDump} (taken before receiving) stays with the backups; a restore is refused while the hand-over is recorded. If ${h?.machine || 'another machine'} is lost for good, press Run the main here again, which restores that dump first.`
    : `A push replaced this database on or before ${switchDate(db.pushBroken.at)} and did not finish, so the bot cannot run on it.${db.replacedBy ? '' : ` Restore the dump ${db.pushBroken.safetyDump} (taken before receiving) with the bot in Maintenance or Off${db.mainConflict ? '' : ', or press Receive again so the other machine can push again'}.`}`, true);
  if (bot.fleetDbReplica && bot.fleetDbReplica.takeover) b('Take-over not finished', 'Press Take over again', true);
  return out;
}

/** The card's database badges in this order: backup alerts, restore, fence, switch, state, migrate. */
export function databaseBadges(bot: Bot, when: When): Badge[] {
  const fb = bot.fleetBackup;
  return [
    ...fleetBackupBadges(fb),
    ...(fb && fb.restoreError ? [{ text: 'DB restore failed', title: fb.restoreError, danger: true }] : []),
    ...(bot.fenceStuck ? [{ text: 'Database fenced', title: bot.fenceStuck, danger: true }] : []),
    ...switchBadges(bot),
    ...maintenanceBadges(bot, when),
    ...migrateBadges(bot),
  ];
}

const LANE_VERB: Record<string, string> = { update: 'Update', restart: 'Restart', build: 'Build', delete: 'Delete' };

// The lane badge.
export function laneBadges(bot: Bot, when: When): Badge[] {
  const lane = bot.lane;
  if (!lane) return [];
  const started = when(Date.parse(lane.startedAt ?? ''));
  if (lane.op === 'delete') {
    return [{ text: 'Delete unfinished', title: `A Delete${lane.keepData ? ' that keeps the data' : ''} started ${started} did not finish. Its containers, image or compose may already be gone. Start, Update and Build are refused until Delete is run again.`, danger: true }];
  }
  if (!lane.interrupted && !lane.ended || lane.ended && bot.status === 'running' || bot.activeOp === lane.op) return [];
  const verb = LANE_VERB[lane.op ?? ''] ?? 'operation';
  const back = lane.wasRunning && bot.status !== 'running' ? ' The bot was running before it; Update or Start brings it back.' : '';
  return [{ text: `${verb} unfinished`, title: `The last ${verb} (started ${started}) ${lane.ended ? 'ended before the manager could confirm that the bot runs' : 'did not finish before the manager last restarted'}.${back}`, danger: true }];
}

/** What an operation is called in a sentence, where its own name does not say it. */
const OP_NOUN: Record<string, string> = { changes: 'save of changes' };
const opNoun = (op: string) => OP_NOUN[op] ?? op;

export function cutOpText(cut: NonNullable<Bot['cutOp']>, when: When): string {
  if (cut.unknown) return "The manager could not read its record of running operations, so whether a manager restart cut an operation on this bot can't be confirmed. Check the bot's state and its logs.";
  const noun = opNoun(cut.op ?? 'operation');
  return `${/^[aeiou]/.test(noun) ? 'An' : 'A'} ${noun} started ${when(Date.parse(cut.startedAt ?? ''))} was running when the manager restarted, so its outcome can't be confirmed. Check the bot's state and its logs.`;
}

// The cut badge: an interrupted lane's badge already names a cut update, restart or build.
export function cutOpBadges(bot: Bot, when: When): Badge[] {
  const cut = bot.cutOp;
  if (!cut || bot.activeOp || (bot.lane?.interrupted && !cut.unknown && bot.lane.op === cut.op)) return [];
  const op = cut.unknown ? '' : opNoun(cut.op ?? 'operation');
  return [{
    text: cut.unknown ? 'Last operation unknown' : `${op.charAt(0).toUpperCase()}${op.slice(1)} cut by restart`,
    title: `${cutOpText(cut, when)} Open Build logs (G) and press X to dismiss this note; starting a new operation on the bot also clears it.`,
    danger: true,
  }];
}

// The pending badge.
export function pendingBadges(bot: Bot): Badge[] {
  if (!bot.pendingApply) return [];
  return [{ text: 'Not applied', title: 'The deployed project changed while this bot was running (a build finished, or a database standby was attached, or env or a config file was saved while it ran), or a start could not apply env or config changes, and is not applied yet. Apply recreates the containers of the services the manager built, and any other container of the app whose definition changed, and restarts the bot for a changed config file; the bot goes offline while its own container is replaced. Restart recreates everything.', danger: false }];
}

/** Why a module repository of the install form is not in the bot yet. */
export function waitingRepoText(r: WaitingRepo): string {
  if (r.error) {
    const error = /[.!?]$/.test(r.error) ? r.error : `${r.error}.`;
    return `${error} ${r.refused ? "The manager tries it again at the bot's next start." : 'The manager keeps trying while the bot runs.'}`;
  }
  return r.sent ? 'The manager sent it to the bot and has no answer yet.' : 'The manager adds it once the bot runs.';
}

export function waitingRepoBadges(bot: Bot): Badge[] {
  const waiting = bot.firstRepos ?? [];
  if (waiting.length === 0) return [];
  const one = waiting.length === 1;
  return [{
    text: one ? '1 module repository from the install is not in the bot yet:' : `${waiting.length} module repositories from the install are not in the bot yet:`,
    title: waiting.map((r) => `${one ? '' : `${r.name}: `}${waitingRepoText(r)}`).join('\n'),
    danger: waiting.some((r) => !!r.refused),
  }];
}

/** The card's badges before the database ones: lane, cut, pending, waiting module repositories. */
export function botNoteBadges(bot: Bot, when: When): Badge[] {
  return [...laneBadges(bot, when), ...cutOpBadges(bot, when), ...pendingBadges(bot), ...waitingRepoBadges(bot)];
}

/** The bot's dismiss outcome (dismissCutOp). */
export function cutDismissOutcome(r: Outcome<CutDismissAnswer>): { ok: boolean | null; text: string } {
  if (r.ok === null) return { ok: null, text: "No answer from the manager, so the dismiss can't be confirmed. Read the bot again before trying again." };
  const res = r.ok === true ? r.value : { success: false, error: r.text };
  if (res.success !== true) return { ok: false, text: res.error || 'The note was not cleared' };
  if (!res.dismissed) return { ok: true, text: 'No cut note stood, so nothing was dismissed.' };
  return { ok: true, text: res.warning ? `Note dismissed, but ${res.warning}.` : 'Note dismissed.' };
}

// The source dropdown's name (getRepoName).
export function sourceName(source: NonNullable<Bot['source']>): string {
  const repo = source.url ? (source.url.replace(/\/\/([^@]+)@/, '//').match(/\/([^/]+?)(?:\.git)?$/)?.[1] ?? source.url) : '';
  return source.composeName || repo || source.id || 'unnamed source';
}

export const WEB_STARTING = "starting (the bot's web UI has not reported reachable yet)";

export function hasDatabaseScreen(bot: Bot): boolean {
  const own = bot.fleetBackup || bot.fleetDbReplica || bot.fleetDbReplicaSeed || bot.fleetWorker || bot.hasDbBackups || hasKeptData(bot);
  return !!own || !!bot.appHooks;
}

export function hasKeptData(bot: Bot): boolean {
  return (!!bot.keptSets && bot.keptSets.length > 0) || !!bot.keptOp;
}

export function keptOpName(op: string | undefined): string {
  return op === 'new-start' ? 'Start on a new database' : op === 'put-back' ? 'Put back' : op === 'delete' ? 'Delete' : 'Keep it';
}

// keptSetDate: a set's id is the time it was set aside, as keptData.ts's keptDate writes it.
export function keptSetDate(id: string | undefined): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})[-:](\d{2})/.exec(String(id || ''));
  return m ? `${m[1]} ${m[2]}:${m[3]} UTC` : String(id || '');
}

export function keptSetLine(set: KeptSetView): string {
  const parts = [
    set.db ? `database volume ${set.db.volume}` : set.copy ? `live copy volume ${set.copy.volume}` : '',
    set.folder ? `data folder ${set.folder}` : '',
  ].filter(Boolean);
  return `${keptSetDate(set.id)}, ${set.by === 'restore' ? 'a database that could not start when a restore set it aside' : `set aside by ${keptOpName(set.by)}`}: ${parts.length ? parts.join(', ') : 'no volume or folder, only its join record'}`;
}

// keptStartShown: the bot is Off and settled (or unsettled only by a missing dbm_admin role), no record is open,
// and it keeps its data in a database.
export function keptStartShown(bot: Bot): boolean {
  const m = bot.maintenance;
  if (!bot.appHooks || bot.keptOp || !m || m.state !== 'off' || !(m.settled || bot.keptNoAdminOff === true)) return false;
  return !!(bot.fleetDb || bot.fleetDbReplica || bot.fleetWorker || bot.dataPlace === 'outside');
}

export function keptStartQuestion(bot: Bot): string[] {
  const variant = bot.keptStartVariant || null;
  const first = variant === 'main'
    ? "The bot's database is stopped, and its volume and the bot's data folder are kept as they are, the folder under the name data.kept-<the start's time>. A new empty database starts on a new volume with the same login, so the Database URL does not change."
    : variant === 'copy'
      ? "This machine's live copy is stopped, and its volume and the bot's data folder are kept as they are; this machine holds no live copy afterwards."
      : variant === 'folder'
        ? "The bot's data folder is kept as it is, under a new name, and its database is not changed."
        : "The manager can't confirm what this start keeps: when the bot list was last read, the bot's settings could not be read or named no database to start again. The start reads them again and refuses if that is still so.";
  return [
    'Start on a new database?',
    `${first} The bot gets a new data folder that holds maintenance.json${bot.fleetJoin ? ", and the join's certificate files," : ''} so its next start is a maintenance boot. The bot stays stopped, and its State becomes Running.${bot.keptNoAdminOff === true ? " Its Off is not confirmed because the database has no dbm_admin role; the start first checks, as the bot's own role and without writing, that no session of the bot uses the database." : ''}`,
    'Put back returns the kept database and folder; Delete removes them after a dump.',
  ];
}

export const keptPutBackQuestion = (date: string, noStart = false) => [
  `Put back the kept data of ${date}?`,
  `What is in use now is kept the same way, and the kept database and folder are used again. The bot stays Off.${noStart ? ' This database could not start when a restore set it aside. If it still does not start, the bot cannot run on it; Put back of the set that then holds what is in use now returns to that.' : ''}`,
];

export const keptDeleteQuestion = (date: string) => [
  `Delete the kept data of ${date}?`,
  "The kept database is copied to a scratch volume, the copy is dumped and the dump is restored in a throwaway database to check it; the kept folder is archived and the archive checked. Only then are the volume and the folder removed. The dump and the archive stay in this manager's backups folder.",
];

// Run again and Keep (which stops a Delete) send on one key press, so both ask first.
export const keptAgainQuestion = (doing: string) => [
  `Run the ${doing} again?`,
  'It goes on from the step the open record reached; the Kept data lines name what is done so far.',
];

export const keptKeepQuestion = (date: string) => [
  `Stop the Delete of the kept data of ${date} (Keep it)?`,
  'Nothing more is deleted: the kept data stays under Kept data. A dump or archive the Delete made so far stays in the backups folder. Refused once the removal began.',
];

/** What the busy line and a no-answer name (keptStart, keptPutBack, keptDelete and keptKeep's doing). */
export function keptDoing(op: 'new-start' | 'put-back' | 'delete' | 'keep', date = ''): string {
  return op === 'new-start' ? 'Start on a new database'
    : op === 'put-back' ? `Put back of the kept data of ${date}`
      : op === 'delete' ? `Delete of the kept data of ${date}` : 'stopping that Delete (Keep it)';
}

// keptAnswer: the route's text and its warning, or its error.
export function keptOutcome(what: string, doing: string, r: Outcome<KeptAnswer>): { ok: boolean | null; text: string } {
  if (r.ok === null) return { ok: null, text: `No answer from the manager (${r.text}); the ${doing} may still be running. Read the Kept data lines again before trying again.` };
  const res: KeptAnswer = r.ok === true ? r.value : { success: false, error: r.text };
  if (res.success !== true) return { ok: false, text: res.error || `${what} was refused` };
  const text = res.text || `${what} finished.`;
  return { ok: true, text: res.warning && !text.includes(res.warning) ? `${text} ${res.warning}` : text };
}

// keptStepWords: the steps an open record reached, in the words of keptData.ts.
export function keptStepWords(rec: KeptOpView): string[] {
  const parts = rec.parts || [];
  const store = parts.includes('db') ? 'db' : parts.includes('copy') ? 'copy' : null;
  const folder = parts.includes('folder');
  let order: string[];
  let words: Array<[string, string | null]>;
  if (rec.op === 'delete') {
    order = ['recorded', 'copy-made', 'dumped', 'scratch-gone', 'checked', 'archived', 'archive-checked', 'removing'];
    words = [
      ['copy-made', store ? 'the kept database was copied to a scratch volume' : null],
      ['dumped', store ? 'the copy was dumped' : null],
      ['scratch-gone', store ? 'the scratch copy was removed' : null],
      ['checked', store ? 'the dump restored cleanly in a throwaway database' : null],
      ['archived', folder ? 'the kept folder was archived' : null],
      ['archive-checked', folder ? 'the archive matched the kept folder' : null],
      ['removing', 'the removal began'],
    ];
  } else if (rec.op === 'new-start' && !rec.undo) {
    order = ['recorded', 'db-stopped', 'db-out', 'swapped', 'folder', 'db-in', 'db-up', 'login'];
    words = [
      ['db-stopped', store === 'db' ? 'the database was stopped' : store === 'copy' ? 'the live copy was stopped' : null],
      ['db-out', store ? 'its service was taken out of the compose' : null],
      ['swapped', 'the earlier data was recorded as kept'],
      ['folder', 'the new data folder was made'],
      ['folder', 'the data folder was set aside'],
      ['folder', 'the new data folder is in use'],
      ['db-in', store === 'db' ? "the new database's service was written" : null],
      ['db-up', store === 'db' ? 'the new database started' : null],
      ['db-up', store === 'db' && rec.keptSsl === true ? 'TLS is on' : null],
      ['login', store === 'db' ? 'its login is open' : null],
    ];
  } else {
    order = ['recorded', 'db-stopped', 'db-out', 'swapped', 'folder', 'db-in', 'settled'];
    words = [
      ['db-stopped', store === 'db' ? 'the database in use was stopped' : store === 'copy' ? 'the live copy in use was stopped' : null],
      ['db-out', store ? 'its service was taken out of the compose' : null],
      ['swapped', 'the kept data was recorded as in use and the data in use as kept'],
      ['folder', !folder ? null : rec.folderMissing ? 'the data folder was found missing and left so' : 'the data folders were exchanged'],
      ['db-in', store === 'db' ? "the database's service was written" : store === 'copy' ? "the live copy's service was written and it started" : null],
      ['settled', 'the Off order ran'],
    ];
  }
  const at = order.indexOf(rec.step ?? '');
  return words.filter(([step, w]) => w && at >= order.indexOf(step)).map(([, w]) => w as string);
}

// keptOpenLineText: a Delete that stopped on one of its whole sentences shows that sentence alone.
export function keptOpenLineText(rec: KeptOpView): string {
  if (rec.op === 'delete' && rec.lastError && /^[A-Z]/.test(rec.lastError)) return rec.lastError;
  const done = keptStepWords(rec);
  const store = (rec.parts || []).some((p) => p === 'db' || p === 'copy');
  const lead = rec.op === 'delete' ? 'Delete' : rec.op === 'new-start' && !rec.undo ? 'Start on a new database' : 'Put back';
  const head = rec.lastError ? `${lead} stopped before it finished: ${rec.lastError}.` : `${lead} has not finished: it runs now, or the manager restarted while it ran.`;
  const next = rec.op === 'delete'
    ? (rec.step !== 'removing' ? 'Run it again to go on, or Keep it to stop here.' : 'Run it again to go on.')
    : rec.op === 'new-start' && !rec.undo && rec.lastError && rec.folderGone
      ? `Run it again to go on, or Put back to ${store ? 'return to the earlier database' : 'close this'}; the data folder stays missing. Until one of them finishes, the bot stays stopped and Start is refused.`
      : rec.op === 'new-start' && !rec.undo
        ? 'Run it again to go on, or Put back to return to the earlier database and data folder; until one of them finishes, the bot stays stopped and Start is refused.'
        : rec.undo
          ? 'Run it again to finish going back to the earlier data; until it finishes, the bot stays stopped and Start is refused.'
          : 'Run it again to go on, or Put back again to reverse it; until one of them finishes, the bot stays stopped and Start is refused.';
  return `${head} Done so far: ${done.length ? done.join(', ') : 'nothing'}. ${next}`;
}

// The Kept data section; its actions are rows of A Actions. Empty when there is nothing to show.
export function keptDataLines(bot: Bot): DbLine[] {
  const sets = bot.keptSets || [];
  const rec = bot.keptOp || null;
  const last = bot.keptLast || null;
  const start = keptStartShown(bot);
  if (!sets.length && !rec && !last && !start) return [];
  return [
    ...(rec ? [err(keptOpenLineText(rec))] : []),
    ...sets.map((s) => tip(keptSetLine(s))),
    ...(last && !rec ? [{ text: `Last, at ${keptSetDate(last.at)}: ${last.text ?? ''}`, ...(last.outcome === 'failed' ? { error: true } : {}) }] : []),
    ...(start ? [tip('Start on a new database is in A Actions.')] : []),
  ];
}

export type DbLayout = 'none' | 'copy' | 'main';

export function layoutOf(bot: Bot): DbLayout {
  if (!bot.fleetDb && !bot.fleetDbReplica && !bot.fleetDbReplicaSeed && !bot.fleetWorker && !bot.hasDbBackups) return 'none';
  return bot.fleetDb ? 'main' : 'copy';
}

// The no-database layout's line.
export function placeText(bot: Bot): string {
  return bot.dataPlace === 'json' ? 'This bot keeps its data in JSON files.'
    : bot.dataPlace === 'outside' ? 'This bot keeps its data in a database this manager does not run.'
      : "Can't confirm where this bot keeps its data: its env store cannot be read.";
}

export function formatBackupSize(bytes: number): string {
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

export function seedPurposeText(purpose: string | undefined, auto: boolean | undefined, cause: string | undefined): string {
  if (purpose === 'reseed-standby' && auto) {
    if (cause === 'cleared') return 'Rebuilding the copy (it had been emptied by a Re-seed or rebuild that stopped)';
    return cause === 'slot' ? 'Rebuilding the copy (the main no longer kept its place)' : 'Rebuilding the copy';
  }
  if (purpose === 'reseed-standby') return 'Re-seeding the standby';
  if (purpose === 'reseed-stale-primary') return 'Re-seeding this database as a standby';
  return 'Provisioning the standby';
}

export function seedDumpLines(seed: SeedView | null | undefined): DbLine[] {
  return seed && seed.safetyDump ? [tip(`A safety dump of this database, taken under a write fence, is kept with the backups as ${seed.safetyDump}.`)] : [];
}

export function seedWarningLines(warning: string | null | undefined): DbLine[] {
  return warning ? [err(warning)] : [];
}

const hourText = (hour: number | undefined) => `${String(hour ?? 0).padStart(2, '0')}:00`;

export function backupTestLine(f: BackupFamilyStatus, when: When): DbLine {
  const t = f.test;
  if (!t) return tip(`No test restore yet; the first runs after the daily backup at ${hourText(f.hour)}.`);
  const file = t.file ?? '';
  if (t.result === 'running') return tip(`Test restore of ${file} running since ${when(t.startedAt ?? NaN)}.`);
  if (t.result === 'interrupted') return tip(`Test restore of ${file} was cut short by a manager restart; it runs again within a minute.`);
  if (t.result === 'passed') return tip(`Test restore of ${file} passed at ${when(t.finishedAt ?? NaN)}: ${t.tables} tables and ${t.rows} rows matched the counts recorded when it was taken${t.text || ''}.`);
  return err(`Test restore of ${file} failed at ${when(t.finishedAt ?? NaN)}: ${t.text || ''}.`);
}

export function backupAlertLines(a: BackupAlert | null | undefined, when: When): DbLine[] {
  if (!a) return [];
  const at = when(a.dmAt ?? NaN);
  const sent = a.dmRepeat ? `At ${at} the bot answered that it had already posted this message, so it posted nothing new.`
    : a.dmPlace === 'channel' ? `The owner was sent a message in the owner messages channel at ${at}.`
      : a.dmPlace === 'dm' ? `The owner was sent a DM at ${at}.`
        : `The owner was sent a Discord message at ${at}.`;
  const line = a.dm === 'sent' ? `${sent}${a.dmNote ? ` The bot's note: ${a.dmNote}` : ''}`
    : a.dm === 'pending' ? 'The message to the owner is being sent.'
      : a.dm === 'failed' ? `The message to the owner could not be sent: ${a.dmError || 'no reason was given'}. The manager tries again every hour.`
        : a.dm === 'unknown' ? (a.dmError ? `The manager can't confirm the owner got the message: ${a.dmError}.` : "The bot did not answer within 30 s, so the manager can't confirm the owner got the message.")
          : 'This app has no notify-owner hook, so this failure shows only here.';
  return [tip(line)];
}

const KEPT_WAIT = "Backups wait until this bot's Start on a new database or Put back finishes.";
const ASIDE_WAIT = "Backups wait until a dump is restored into the new database, which does not hold the bot's data yet.";
const NOTICE_WAIT = 'Backups wait while the notice of the last restore stands: restore a dump again, or dismiss the notice to keep the database as it is now.';

export function backupStatusLines(f: BackupFamilyStatus | null | undefined, when: When): DbLine[] {
  if (!f) return [];
  return [...databaseDownLines(f, when), ...scheduleLines(f, when)];
}

function databaseDownLines(f: BackupFamilyStatus, when: When): DbLine[] {
  if (!f.down) return [];
  const since = when(f.down.since);
  if (!f.down.error) return [tip(`The database has not run since ${since} while the bot runs; the manager starts it within two minutes.`)];
  return [
    err(`The database has not run since ${since} while the bot runs, and the manager could not start it: ${f.down.error}. It tries again every 10 minutes. When it can't start at all, choose Off on the State screen, then restore a backup here.`),
    ...backupAlertLines(f.alerts?.down, when),
  ];
}

function scheduleLines(f: BackupFamilyStatus, when: When): DbLine[] {
  const testAlert = f.alerts && f.alerts.test ? [backupTestLine(f, when), ...backupAlertLines(f.alerts.test, when)] : [];
  if (!f.enabled) return [err('Backups are off for this bot: no backup is taken and none is deleted.'), ...testAlert];
  if (f.skip === 'scope') return testAlert;
  if (f.skip === 'seed') return [tip('Backups of this copy start after its seed finishes.'), ...testAlert];
  if (f.skip === 'kept') return [tip(KEPT_WAIT), ...testAlert];
  if (f.skip === 'aside') return [tip(ASIDE_WAIT), ...testAlert];
  if (f.skip === 'notice') return [tip(NOTICE_WAIT), ...testAlert];
  const file = f.lastFile || '';
  const failing = f.alerts && f.alerts.dumps;
  const lines: DbLine[] = [];
  if (f.paused && f.down) lines.push(tip(`No backup is taken while the database is down. Newest backup: ${f.lastFile ? file : 'none'}.`));
  else if (f.paused) lines.push(tip(`The database container is not running, so no backup is taken; nothing can change in it while it is stopped. Newest backup: ${f.lastFile ? file : 'none'}.`));
  else if (failing) lines.push(err(`No backup has succeeded since ${when(f.failingSince || failing.since || NaN)}.${f.lastError ? ` Last error: ${f.lastError}.` : ''}`));
  else if (f.lastError) lines.push(err(`The last backup attempt failed: ${f.lastError}. The next attempt starts at the next hour.`));
  if (f.listError) lines.push(err(`${f.listError}.`));
  if (!f.paused && f.lastFile) {
    lines.push(tip(f.family === 'copy'
      ? `Last backup of this copy: ${file} at ${when(f.lastAt ?? NaN)}, ${f.dataAt ? `holding changes up to ${when(f.dataAt)}` : 'holding no replayed change yet'}.`
      : `Last backup: ${file} at ${when(f.lastAt ?? NaN)}. Hourly backups are kept for 48 hours and daily ones for 30 days; the daily backup and its test restore run at ${hourText(f.hour)}.`));
  } else if (!f.paused && !failing && !f.lastError && !f.listError) {
    lines.push(tip('No backup yet; the first one starts within a minute.'));
  }
  lines.push(...backupAlertLines(failing, when), backupTestLine(f, when), ...backupAlertLines(f.alerts && f.alerts.test, when));
  return lines;
}

export function fleetBackupErrorLines(fb: FleetBackupStatus | null | undefined, when: When): DbLine[] {
  return [...(fb?.restoreError ? [err(`${fb.restoreError}.`)] : []), ...backupStatusLines(fb?.main, when)];
}

export function copyDumpLines(info: BackupFamilyStatus | null | undefined, when: When): DbLine[] {
  return info ? backupStatusLines(info, when) : [];
}

export function emptyBackupsText(fb: FleetBackupStatus): string {
  return !fb.enabled
    ? 'Backups are off for this bot: no backup is taken and none is deleted.'
    : fb.scoped === false
      ? 'No backups. Scheduled dumps are skipped: the stored database URL does not point at the database this manager provisioned.'
      : fb.scoped === null
        ? 'No backups. Scheduled dumps are paused: the stored database URL could not be read, so its scope cannot be checked.'
        : fb.main?.skip === 'kept'
          ? `No backups. ${KEPT_WAIT}`
          : fb.main?.skip === 'aside'
            ? `No backups. ${ASIDE_WAIT}`
            : fb.main?.skip === 'notice'
              ? `No backups. ${NOTICE_WAIT}`
              : 'No backup yet; the first one starts within a minute.';
}

const because = (r: { text: string }) => (r.text ? ` (${r.text})` : '');

export function stateLineText(r: Outcome<{ summary?: string }> | null): string {
  if (!r) return 'Reading the state.';
  if (r.ok === true) return r.value.summary || '';
  if (r.ok === false) return r.text;
  return `No answer from the manager, so the bot's state can't be shown${because(r)}.`;
}

export function memoryLineText(r: Outcome<MemoryAnswer> | null): string {
  const lead = 'Room to reshard beside the running shards: ';
  if (!r) return `${lead}reading.`;
  if (r.ok === null) return `${lead}can't confirm: no answer from the manager${because(r)}`;
  if (r.ok === false) return `${lead}can't confirm: ${r.text || 'the manager refused the reading'}`;
  const res = r.value;
  const m = res.memory || {};
  if (m.running === false) return `${lead}the bot is not running`;
  const sent = res.sent?.kind === 'no-hook' ? "; this bot's build does not take the reading"
    : res.sent?.kind === 'failed' ? (res.sent.unknown ? `; can't confirm the bot got it: ${res.sent.error}` : `; the bot did not get it: ${res.sent.error}`) : '';
  if (m.room === true || m.room === false) return `${lead}${m.room ? 'yes' : 'no'}, ${m.freeMb} MB free for ${m.useMb} MB${sent}`;
  return `${lead}can't confirm: ${m.error || 'no reading'}${sent}`;
}

// connectionLineText; '' when nothing needs saying.
export function connectionLineText(r: Outcome<ConnectionsAnswer> | null): string {
  const lead = "Connections: can't confirm that this database accepts every connection the bot can open: ";
  if (!r) return '';
  if (r.ok === null) return `${lead}no answer from the manager${because(r)}`;
  if (r.ok === false) return `${lead}${r.text}`;
  const c = r.value.connections || {};
  if (c.state === 'unread') return `${lead}${c.error}`;
  if (c.state !== 'read' || (c.count ?? 0) <= (c.allowed ?? 0)) return '';
  const machines = c.machines === 1 ? '1 machine' : `${c.machines} machines`;
  const tail = c.overlap ? ' (during a reshard beside the running shards)' : '';
  return `Connections: this bot's ${machines} seen in the last 7 days can open up to ${c.count} connections to this database at once${tail}, more than the ${c.allowed} it accepts (max_connections ${c.max}, less ${c.reserved} that Postgres reserves for superusers and for roles granted pg_use_reserved_connections). A connection past that is refused.`;
}

/** The retrying text for a refused or unanswered read, with the reason. */
export function retryingText(page: string, r: { ok: false | null; text: string }): string {
  return r.ok === null ? `${page} (no answer: ${r.text}); retrying.` : `${page}${r.text ? ` (${r.text})` : ''}; retrying.`;
}

// The seed lines of the main layout; Cancel and Dismiss are rows of A Actions.
export function seedBannerLines(r: Outcome<ReplicaAnswer> | null): DbLine[] {
  if (!r) return [];
  if (r.ok !== true) return [tip(retryingText('Could not read the seed state', r))];
  const rep = r.value.replica || null;
  if (rep && rep.provisioning) {
    const p = rep.provisioning;
    return [
      ...seedWarningLines(rep.pinsWarning),
      tip(`${seedPurposeText(p.purpose, p.auto, p.cause)}: ${p.phase} (${p.forSeconds}s). Seeding copies the whole database; large fleets take a while.`),
      ...seedDumpLines(p),
      ...(p.cancelRequested ? [tip('Cancelling at the next step...')] : []),
    ];
  }
  if (rep && rep.parkedSeed) {
    const k = rep.parkedSeed;
    return [...seedWarningLines(rep.pinsWarning), err(`${seedPurposeText(k.purpose, k.auto, k.cause)} stopped during ${k.phase}: ${k.lastError}`), ...seedDumpLines(k)];
  }
  return seedWarningLines(rep && rep.pinsWarning);
}

export function joinStateLines(join: ReplicaAnswer['join']): DbLine[] {
  if (!join) return [];
  if (join.owed) return [err(join.owed), ...(join.addressesError ? [err(join.addressesError)] : [])];
  return [
    tip(`Joined the main at ${join.host}:${Number(join.port)} (${join.machine}).`),
    ...(join.listSource ? [tip(join.listSource)] : []),
    ...(join.codeUnreadable ? [err('The stored join code no longer decrypts (the manager encryption key changed or was lost); paste the join code again.')] : []),
    ...(join.addressesError ? [err(join.addressesError)] : []),
  ];
}

export function alertOutcomeLines(rebuild: ReplicaAnswer['rebuild'], key: string): DbLine[] {
  const a = rebuild && rebuild.alerts ? rebuild.alerts[key] : null;
  return a && a.outcome ? [tip(a.outcome)] : [];
}

export function rebuiltLines(rebuild: ReplicaAnswer['rebuild'], replica: ReplicaAnswer['replica']): DbLine[] {
  if (!rebuild || !rebuild.rebuilt || (replica && replica.rebuiltShown)) return [];
  return [tip(rebuild.rebuilt)];
}

export function rebuildLines(rebuild: ReplicaAnswer['rebuild']): DbLine[] {
  if (!rebuild || !rebuild.text) return [];
  return [err(rebuild.text), ...(rebuild.kind === 'held' ? alertOutcomeLines(rebuild, 'held') : [])];
}

const ENV_KEYS = 'E Env on the bot screen; when the bot runs, press S Stop before that and S Start after it.';

function requiredNames(names: string[]): string {
  const list = names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `its required variable${names.length === 1 ? '' : 's'} ${list} ${names.length === 1 ? 'is' : 'are'} not set`;
}

const requiredUnread = (why: string) => `Can't confirm the variables of the bot on this machine: ${why}.`;

export function requiredEnvLines(env: ReplicaAnswer['requiredEnv']): DbLine[] {
  if (!env) return [];
  return [
    ...(env.missing.length > 0 ? [err(`After a take-over the bot can't serve here: ${requiredNames(env.missing)}. Enter ${env.missing.length === 1 ? 'it' : 'them'} with ${ENV_KEYS}`)] : []),
    ...(env.unread ? [err(requiredUnread(env.unread))] : []),
  ];
}

/** What the question of Take over says about the bot's required variables; no read is said as one that can't confirm them. */
export function takeOverEnvCaution(r: Outcome<ReplicaAnswer> | null): string[] {
  if (!r) return [requiredUnread('the manager has not answered yet')];
  if (r.ok !== true) return [requiredUnread(r.ok === null ? `no answer from the manager (${r.text})` : `the manager refused the reading${r.text ? ` (${r.text})` : ''}`)];
  const env = r.value.requiredEnv;
  if (!env) return [];
  return [
    ...(env.missing.length > 0 ? [`The bot can't serve here yet: ${requiredNames(env.missing)}. You can take over now and enter ${env.missing.length === 1 ? 'it' : 'them'} later, with ${ENV_KEYS}`] : []),
    ...(env.unread ? [requiredUnread(env.unread)] : []),
  ];
}

export const REPLICA_CONSENT = 'This copy follows the main and never takes over by itself.';

// The copy layout's lines; its actions are rows of A Actions.
export function replicaLines(r: Outcome<ReplicaAnswer> | null, when: When): DbLine[] {
  if (!r) return [tip('Loading...')];
  if (r.ok !== true) return [err(retryingText("Failed to load the copy's status", r))];
  const res = r.value;
  const rep = res.replica || { present: false };
  const parked = rep.parkedSeed || null;
  const errLines: DbLine[] = [
    ...seedWarningLines(rep.pinsWarning),
    ...(parked
      ? [err(`${seedPurposeText(parked.purpose, parked.auto, parked.cause)} stopped during ${parked.phase}: ${parked.lastError}`), ...seedDumpLines(parked), ...alertOutcomeLines(res.rebuild, 'stopped')]
      : rep.seedNote ? [err(rep.seedNote)]
        : rep.lastError ? [err(`The copy needs attention: ${rep.lastError}`)]
          : !rep.live && rep.probeError ? [err(`Could not read the copy (${rep.probeError}); its state is unknown.`)] : []),
    ...rebuiltLines(res.rebuild, rep),
    ...requiredEnvLines(res.requiredEnv),
  ];
  if (rep.provisioning) {
    const p = rep.provisioning;
    return [
      ...errLines,
      tip(`${seedPurposeText(p.purpose, p.auto, p.cause)}: ${p.phase} (${p.forSeconds}s). Seeding copies the whole database; large fleets take a while.`),
      ...(p.cancelRequested ? [tip('Cancelling at the next step...')] : p.cancelable ? [] : [tip('Past the point of cancelling: the copy is complete and its database is starting.')]),
    ];
  }
  if (!rep.record) return [...errLines, ...joinStateLines(res.join)];
  const live = rep.live || {};
  const lagText = live.caughtUp === true
    ? (live.receiverStatus === 'streaming' ? ', caught up' : '; it replayed everything received before the link dropped')
    : live.replayLagSeconds != null ? `, replay lag ${live.replayLagSeconds.toFixed(1)}s`
      : live.clockSkewSeconds != null ? `; this machine's clock runs ${live.clockSkewSeconds}s behind the main's, so the time behind cannot be read` : '';
  const laggingBehind = live.caughtUp !== true && live.replayLagSeconds != null && live.replayLagSeconds > 60;
  const state: DbLine[] = !rep.live ? []
    : !live.running ? [err("The copy's database container is not running: it is receiving nothing and falls further behind every minute.")]
      : live.inRecovery === false
        ? [err('This copy has been PROMOTED outside the manager and no longer follows a main. Take over makes it this machine\'s main database: the manager checks the old main, then raises this copy\'s generation before any bot can use it. If the promotion was a mistake, press Remove replica and add the copy again; that deletes every write made to this copy since the promote.')]
        : live.receiverStatus !== 'streaming'
          ? [err(`Not streaming from the main (${live.receiverStatus || 'no connection'})${lagText}. Check the main's published port, then re-seed if the gap is large.`)]
          : [tip(`Receiver: streaming${lagText}${laggingBehind ? ' - a take-over now would lose that much' : ''}`)];
  const rec = rep.record;
  return [
    ...errLines,
    tip(`Follows ${rec.primaryHost}:${rec.primaryPort}${rec.publicHost ? `; this copy serves at ${rec.publicHost}:${rec.hostPort} once you promote it` : ''}.`),
    ...joinStateLines(res.join),
    tip(REPLICA_CONSENT),
    ...state,
    ...rebuildLines(res.rebuild),
    ...copyDumpLines(res.copyBackup, when),
    ...(res.join && res.join.owed ? [] : [tip('The bot on this instance learns its copy when its container is next recreated: Apply (in place) or Restart on the bot screen.')]),
  ];
}

// How long ago a machine last read the database list.
export function readAgo(seconds: number): string {
  if (seconds < 60) return 'less than a minute ago';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(seconds / 3600);
  return hours < 48 ? `${hours} hours ago` : `${Math.floor(seconds / 86400)} days ago`;
}

// The bot and machine of a login's last read, else its address row's machine.
export function loginWho(l: MachineLogin): string {
  return l.read ? (l.read.bot === l.read.machine ? l.read.bot : `${l.read.bot} on ${l.read.machine}`) : (l.machine || 'no address listed');
}

// The main's Replication lines; Enable, Apply bound, Drop slot, the join code and Disable are rows of A Actions.
export function replicationLines(r: Outcome<{ replication?: ReplicationStatus }> | null, when: When): DbLine[] {
  if (!r) return [tip('Loading...')];
  if (r.ok !== true) return [err(retryingText('Failed to load replication status', r))];
  const rep = r.value.replication || { enabled: false };
  if (!rep.enabled) return [tip('A copy of this database on another machine. Without one, this machine dying takes the database with it and no other machine can take over as the main.')];
  const live = rep.live;
  const reach = rep.reachability;
  const reachAge = reach && (reach.ageSeconds ?? 0) > 0 ? ` (checked ${reach.ageSeconds}s ago)` : '';
  const reachLines: DbLine[] = !live ? []
    : reach && reach.ok ? [tip(`Endpoint reachable from containers${reachAge}`)]
      : reach && reach.unchecked ? [tip(`Endpoint not checked: ${reach.error || 'no reason given'}`)]
        : reach ? [
          tip(`Endpoint NOT reachable from containers yet (restart pending, or blocked by a firewall / hairpin routing): ${reach.error || 'no response'}${reachAge}`),
          tip('Other machines need this address and port open. A machine that cannot open a port can be the main only when it runs alone.'),
        ] : [];
  const keepBytes = (() => {
    const m = /^(-?\d+)\s*(kB|MB|GB|TB)?$/.exec((live && live.slotWalKeep) || '');
    if (!m || Number(m[1]) < 0) return null;
    const f = ({ kB: 1024, MB: 1048576, GB: 1073741824, TB: 1099511627776 } as Record<string, number>)[m[2] || 'MB'];
    return Number(m[1]) * f;
  })();
  const slots = (live && live.slots) || [];
  const fleetSlots = slots.filter((s) => s.fleet);
  const otherSlots = slots.filter((s) => !s.fleet);
  const fleetSlotLines: DbLine[] = fleetSlots.length === 0
    ? [tip('No copy attached: this machine dying would take this bot\'s database with it. Paste the join code into another machine\'s manager to add one.')]
    : fleetSlots.map((s) => {
      const who = s.machine ? `The copy on ${s.machine} (slot ${s.slot})` : `The copy on slot ${s.slot}${s.clientAddr ? ` (${s.clientAddr})` : ''}`;
      const retained = s.retainedBytes != null ? Math.round(s.retainedBytes / 1048576) : null;
      if (s.walStatus === 'lost') return err(`${who} was invalidated: it kept more WAL than the bound. The copy's manager rebuilds it from this database when it next checks; drop the slot if that copy is gone.`);
      if (s.walStatus === 'unreserved') return err(`${who} is past the WAL bound and about to be invalidated; reconnect the copy now.`);
      if (!s.active) return err(`${who} is not connected: its copy, if it still exists, is falling behind${retained != null ? `, and the slot keeps ${retained} MB of WAL` : ''}. Drop the slot if that copy is gone.`);
      if (s.state !== 'streaming') return err(`${who} is ${s.state || 'not streaming'}, not streaming: the copy is going stale.`);
      const lag = s.replayLagSeconds;
      const behind = s.behindBytes == null ? '' : s.behindBytes === 0 ? ', caught up' : s.behindBytes < 1048576 ? ', less than 1 MB behind' : `, ${Math.round(s.behindBytes / 1048576)} MB behind`;
      const lagText = `${behind}${lag != null ? `, replay lag ${lag.toFixed(1)}s` : ''}`;
      const warn = lag != null && lag > 60;
      const retain = keepBytes !== null && s.retainedBytes != null && s.retainedBytes > keepBytes / 2 ? ` - retains ${retained} MB of WAL (bound ${Math.round(keepBytes / 1048576)} MB)` : '';
      return tip(`${who}: streaming${lagText}${warn ? ' - a take-over by it now would lose that much' : ''}${retain}`);
    });
  const slotLines: DbLine[] = !live ? [] : [...fleetSlotLines, ...otherSlots.map((s) => tip(`Slot ${s.slot} (not a fleet copy): ${s.walStatus}${s.active ? ', active' : ''}`))];
  const loginState = (l: MachineLogin) => !l.member ? 'blocked, not removed yet'
    : !l.canLogin ? 'closed (replication was disabled)'
      : l.slotState === 'active' ? (l.client ? `streaming from ${l.client}` : 'streaming')
        : l.slotState === 'absent' ? 'no slot' : 'not connected';
  const reads = live && live.reads;
  const loginRead = (l: MachineLogin) => l.own ? ''
    : l.read ? `last read the database list ${readAgo(l.read.agoSeconds)}`
      : reads && reads.state === 'recorded' ? `no read of the database list recorded since ${when(Date.parse(reads.since))}` : '';
  const readsLines: DbLine[] = !reads || reads.state === 'recorded' ? []
    : reads.state === 'none' ? [tip('This database does not record yet when each machine last read the database list.')]
      : [err(`When each machine last read the database list could not be read (${reads.reason || 'no reason given'}).`)];
  const loginLines: DbLine[] = !live ? []
    : !Array.isArray(live.logins) ? [err('The machine logins could not be read.')]
      : [tip('Machine logins'), ...readsLines, ...live.logins.map((l) => {
        const read = loginRead(l);
        return tip(`${loginWho(l)} (${l.login})${l.own ? ' (this machine)' : ''}: ${loginState(l)}${read ? `; ${read}` : ''}`);
      })];
  const keepTip = live && live.slotWalKeep === '-1' ? ' - WAL retention UNBOUNDED' : live && live.slotWalKeep ? ` - WAL bound ${live.slotWalKeep}` : '';
  const dbState = live ? (live.sslOn ? '' : ' - ssl not active yet, restart the instance') : rep.probeError ? ` - could not read the database (${rep.probeError})` : ' - database not running';
  return [
    tip(`Replication endpoint ${rep.publicHost}:${rep.hostPort} (TLS required off this machine)${dbState}${keepTip}`),
    ...(rep.disablingSince ? [err(`A Disable of replication started on ${when(Date.parse(rep.disablingSince))} did not finish: some of its steps may already have run (the join login and the machines' logins may be closed, the copies' slots dropped). Press Disable replication to finish it.`)] : []),
    ...(rep.enableUnfinished ? [err('Enable replication has not finished on this database, so other machines may not be able to join or copy it. Disable replication, then Enable replication, runs all of its steps again.')] : []),
    ...reachLines,
    ...slotLines,
    ...loginLines,
  ];
}

// The Move lines; the move actions are rows of A Actions.
export function switchLines(bot: Bot, r: Outcome<SwitchAnswer> | null): DbLine[] {
  if (!r) return [];
  if (r.ok === null) return [err(`No answer from the manager (${r.text}); the move controls${bot.fleetDb ? ' other than Keep this machine as the main' : ''} are not shown. Retrying.`)];
  if (r.ok === false) return [err(retryingText('Could not read the move state', r))];
  const view = r.value;
  const lines = (view.lines || []).map(tip);
  if (!bot.fleetDb) return lines;
  const db = bot.fleetDb;
  const g = view.generation;
  const genLines: DbLine[] = !g || db.replacedBy || db.mainConflict || db.pushBroken || db.handover || db.receive || view.takeover ? []
    : g.error ? [tip(`Can't confirm this database's generation: ${g.error}`)]
      : [tip(`This database is the main${g.machine ? `: ${g.machine},` : ','} generation ${g.generation}${g.since ? ` since ${g.since.slice(0, 10)} ${g.since.slice(11, 16)} UTC` : ''}.`)];
  const peerLines = view.peerCheck?.text ? [err(view.peerCheck.text)] : [];
  return [...genLines, ...peerLines, ...lines];
}

/**
 * The host folder of a bot's dumps by hostBotDirFor's rule: HOST_DATA_DIR, else DATA_DIR
 * resolved; null when the dbm process has neither.
 */
export function hostDataRoot(env: NodeJS.ProcessEnv): string | null {
  const raw = env.HOST_DATA_DIR || (env.DATA_DIR ? path.resolve(env.DATA_DIR) : '');
  return raw ? raw.replace(/\\/g, '/').replace(/\/+$/, '') : null;
}

export function backupFolder(botId: string): string {
  return `backups/${botId}/fleet-postgres`;
}

/** Where the focused dump and its counts file are, for copying them off the machine. */
export function hostPathLines(root: string | null, botId: string, file: string, hasCounts: boolean): string[] {
  return [
    root ? `Folder on the host: ${root}/${backupFolder(botId)}` : `In the manager's data folder: ${backupFolder(botId)}`,
    `Dump: ${file}`,
    ...(hasCounts ? [`Counts file: ${file}.json`, 'Copy both files to keep the counts check.'] : [`Counts file: ${file}.json could not be read.`]),
  ];
}

const MOVE_OUT_HEAD = (file: string) => `The backup ${file} is ready in this bot's backups folder.`;
const MOVE_OUT_HEAD_END = 'with the bot in Maintenance or Off.';

/**
 * moveOut's text with where the backup is on this host (plan section 5, owner question M4 Q1
 * option (a)): its sentence up to "with the bot in Maintenance or Off." becomes the
 * file and the moved- name; the rest of the route's text is kept. A text that starts otherwise is kept whole after the
 * host path lines. The counts file is not copied: it names its own dump, readRestoreMeta reads only
 * <dump>.json, refuses one that names another dump and restores a moved- dump without one.
 */
export function moveOutText(root: string | null, botId: string, file: string, text: string): string {
  const paths = hostPathLines(root, botId, file, true).slice(0, 2).join('; ');
  const end = text.indexOf(MOVE_OUT_HEAD_END);
  if (!text.startsWith(MOVE_OUT_HEAD(file)) || end < 0) return `${paths}. ${text}`;
  const stem = file.replace(/^pre-move-/, '').replace(/\.dump$/, '');
  const rest = text.slice(end + MOVE_OUT_HEAD_END.length).trim();
  return `The backup ${file} is ready. ${paths}. Copy only the dump to the other machine's backups folder for that bot, under a name that `
    + `does not end in .dump (for example moved-${stem}.part), then rename it moved-${stem}.dump there and restore it with the bot in `
    + `Maintenance or Off. Do not copy its counts file ${file}.json: it names ${file}, so a copy renamed to match the moved- dump is `
    + `refused, and a moved- dump restores without one.${rest ? ` ${rest}` : ''}`;
}

export function orphanLines(r: Outcome<{ folders?: Array<{ id: string; dumps: number | null; folder: string }> }> | null, root: string | null): string[] {
  if (!r) return [];
  if (r.ok === null) return [`The manager could not list database dumps of removed instances: no answer (${r.text})`];
  if (r.ok === false) return [`The manager could not list database dumps of removed instances: ${r.text || 'no answer'}`];
  const folders = r.value.folders || [];
  if (folders.length === 0) return [];
  return [
    "Database dumps of removed instances are kept in the manager's data folder:",
    ...folders.map((f) => `${root ? `${root}/${f.folder}` : f.folder}: ${f.dumps === null ? 'the folder could not be read' : `${f.dumps} ${f.dumps === 1 ? 'dump' : 'dumps'}`}`),
  ];
}

export function heldLineText(held: Held | null | undefined): string {
  if (!held) return '';
  const line = held.state === 'yes' ? "The bot's last answer: it saved every change it held."
    : held.state === 'no' ? `The bot reports changes it could not save: ${Number(held.guilds) || 0} guild(s), ${Number(held.files) || 0} file(s). Its log names them.`
      : held.state === 'unknown' ? "The manager can't confirm the bot saved the changes it holds: its last answer did not say."
        : held.state === 'stopped' ? 'The bot was stopped without confirming that it saved what it held.'
          : '';
  return line && held.note ? `${line} The bot's note: ${held.note}` : line;
}

export type HeldAction = 'restart' | 'update' | 'apply' | 'off' | 'stop';

// heldWarningText: what a stop or recreate drops; '' when there is nothing to warn about.
export function heldWarningText(bot: Bot | undefined, action: HeldAction): string {
  const m = bot && bot.maintenance;
  const held = m && m.state !== 'running' ? m.held : null;
  if (!bot || bot.status !== 'running' || !held || (held.state !== 'no' && held.state !== 'unknown')) return '';
  const lead = held.state === 'no'
    ? `The bot reports changes it could not save: ${Number(held.guilds) || 0} guild(s), ${Number(held.files) || 0} file(s).`
    : "The manager can't confirm the bot saved the changes it holds.";
  const note = held.note ? ` The bot's note: ${held.note}` : '';
  const what = held.state === 'no' ? 'those changes' : 'any it still holds';
  if (action === 'update' && m?.state === 'off') {
    const retry = m.settled ? '' : ` Off is not confirmed, so the manager keeps trying to stop the bot, and that stop drops ${what}.`;
    return `${lead}${note} The update does not stop or replace the bot that still runs, so the update itself drops nothing.${retry}`;
  }
  const does = { restart: 'A restart stops the bot and drops', update: 'An update recreates the bot and drops', apply: 'Apply recreates the bot and drops', off: 'Off stops the bot and drops', stop: 'Stopping the bot drops' }[action];
  const ask = { restart: 'Restart anyway?', update: 'Update anyway?', apply: 'Apply anyway?', off: 'Choose Off anyway?', stop: 'Stop anyway?' }[action];
  return `${lead}${note} ${does} ${what}. ${ask}`;
}

export const KIND_NOTES: Record<string, string> = {
  database: "Once Maintenance or Off is confirmed, the manager has blocked the bot's database login and closed its open connections, so no process of this bot, on any machine, can write until Running. When it cannot block the login (the database does not start, or has no dbm_admin role), the change stays not confirmed and the login may still be open.",
  copy: 'This machine holds a live copy of the database. Only the manager of the machine with the main database can block the login; here the bot is put into maintenance through its own answer.',
  external: "The bot's database is not run by this manager, so its login is not blocked; the bot is put into maintenance through its own answer.",
  json: 'The bot keeps its data in files, so it is put into maintenance through its own answer.',
  none: 'This app declares no lifecycle hooks, so Maintenance is not available; Off stops the bot.',
};

export function stateLineFor(state: string, kind: string | null | undefined): string {
  if (state === 'running') return 'The bot runs normally.';
  if (state === 'maintenance') return 'The bot stays online and answers every command with the message below; no module code runs. Members who join get no welcome or auto-role, messages earn no XP, and reminders that fall due fire when maintenance ends.';
  return `The bot is stopped.${kind === 'database' ? " The manager also tries to block the bot's login in its database, and to keep the database running for backups and copies." : ''}`;
}

// The record and last lines; the Migrate action is the screen's M key.
export function migrateRecordLines(view: MigrateView, when: When): string[] {
  const at = (v: string | number | undefined) => when(typeof v === 'number' ? v : Date.parse(v ?? ''));
  return [
    ...(view.record ? [`Migration to ${migrateName(view.record.to)}, opened ${at(view.record.openedAt)}: ${view.record.text || ''}`] : []),
    ...(view.last ? [`Last migration (${at(view.last.at)}): ${view.last.text}`] : []),
  ];
}

export function migrateConfirmText(bot: Bot, view: MigrateView): string {
  const name = bot.displayName || bot.id;
  const steps = 'The bot restarts once into maintenance, then copies its data while it stays in Maintenance.';
  const adopt = (x: string, extra: string[]) => {
    const parts = ['the bot does not restart', ...extra];
    const said = parts.length < 3 ? parts.join(', and ') : `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
    return ` If the bot is already running a move to ${x} that the manager did not start, the manager follows that move instead: ${said}.`;
  };
  if (view.to === 'postgres') {
    const where = view.companion ? 'the managed Postgres on this server' : `Postgres at ${String(view.destination).replace(/^([^/]*:[^/]*):(\d+)\//, '[$1]:$2/')}`;
    return `Migrate ${name}'s data to ${where}? ${steps} Once the copy is checked, its Data Backend becomes Postgres and it leaves Maintenance. Its JSON files stay in its data folder.${adopt('Postgres', [])}`;
  }
  const sharers = view.sharers && view.sharers.length ? ` ${view.sharers.join(', ')} use the same database: they are stopped for the migration and stay stopped after it.`
    : view.unlisted ? ` The manager can't tell which other bots use the same database (${view.unlisted}); each one it finds is stopped for the migration and stays stopped after it.` : '';
  const fence = view.fenced ? " While the migration runs, the database refuses every new connection but this bot's and the manager's, so any other bot or program that uses it and is not named here gets login errors until the migration ends; its open connections under another database login are closed, and while one under this bot's own login stays open, the move fails with nothing switched." : '';
  return `Migrate ${name}'s data to JSON files? ${steps} Once the copy is checked, the database store is renamed aside (kept, not deleted), its Data Backend becomes JSON files and it leaves Maintenance.${sharers}${fence}${adopt('JSON files', [
    ...(view.sharers && view.sharers.length ? ['no bot named above is stopped while that move runs'] : view.unlisted ? ['no other bot is stopped while that move runs'] : []),
    ...(view.fenced ? ['the database stays open to other connections'] : []),
  ])}`;
}

// startMigrate's acceptance, with the terminal's screen name.
export function migrateAcceptedText(view: MigrateView, channelClosed = false): string {
  const lead = view.record
    ? `The manager goes on with the open migration to ${migrateName(view.to ?? undefined)}`
    : `The manager accepted the migration to ${migrateName(view.to ?? undefined)}`;
  return channelClosed
    ? `${lead}; the event channel is closed, so this screen does not show its progress: press Esc, then T, to follow it.`
    : `${lead}; the State screen shows its progress and its outcome`;
}

// The line under the backup list.
export const RESTORE_TIP = 'Restoring a backup rewinds every guild\'s data on this database at once. The database is fenced (it refuses every connection but the manager\'s and is read-only) and a fresh safety dump is taken under that fence before anything changes (skipped only when the database itself is missing).';

/** How a dump from elsewhere is brought in (owner question M4 Q1, option (a)): copied into the backups folder. */
export function copyInText(root: string | null, botId: string): string {
  const where = root ? `${root}/${backupFolder(botId)} on the host` : `${backupFolder(botId)} in the manager's data folder`;
  return `A dump from elsewhere: copy it into ${where}. It restores when its counts file <name>.dump.json is copied beside it under the name it was written with: the counts file names its dump, and one renamed to fit another dump is refused. A dump named moved-<anything>.dump restores without a counts file, as a move: this machine becomes the bot's main. Copy it under a name that does not end in .dump (for example <name>.part) and rename it once the copy is complete: this screen lists every .dump file, and a restore of a file still being copied fails after the database was dropped (the safety dump is kept). A copied dump named hourly-<time>.dump or daily-<time>.dump whose time is older than 48 hours (hourly) or 30 days (daily) is deleted at the next trim.`;
}

// saveFleetBackupConfig's outcomes.
export function scheduleOutcome(r: Outcome<BackupConfigAnswer>): { ok: boolean | null; text: string; stored: { enabled: boolean; hour: number } | null } {
  if (r.ok !== true) {
    return r.ok === null
      ? { ok: null, text: "No answer from the manager, so the backup settings change can't be confirmed. Check whether it took effect before trying again.", stored: null }
      : { ok: false, text: r.text || 'Failed to save backup settings', stored: null };
  }
  const res = r.value;
  const fb = res.fleetBackup;
  const valid = !!fb && typeof fb.enabled === 'boolean' && typeof fb.hour === 'number';
  const stored = valid ? { enabled: fb!.enabled as boolean, hour: fb!.hour as number } : null;
  if (res.success === true && stored) return { ok: true, text: `Backup settings saved: backups ${stored.enabled ? 'on' : 'off'}, daily backup and test restore at ${String(stored.hour).padStart(2, '0')}:00.`, stored };
  if (res.success !== true && stored) return { ok: false, text: res.error || 'The backup settings were changed elsewhere. Nothing was saved.', stored };
  if (res.success === true) return { ok: null, text: "Can't confirm the backup settings: the manager did not return them. Reopen this screen to see what is stored.", stored: null };
  return { ok: false, text: res.error || 'Failed to save backup settings', stored: null };
}

export function restoreSharersText(r: Outcome<RestorePreview>, botId: string): string {
  if (r.ok === null) return 'The manager did not answer the list of other instances that share it; the ones docker shows running when the restore starts are stopped';
  const res = r.ok === true ? r.value : { success: false, error: r.text };
  if (!res.success || !Array.isArray(res.instances)) return `The manager could not list the other instances that share it (${res.error || 'no answer'}); the ones docker shows running when the restore starts are stopped`;
  const others = res.instances.filter((i) => i.id !== botId);
  if (others.length === 0) return 'No other instance on this manager shares it';
  const names = others.map((i) => `${i.displayName} (${i.running === true ? 'running now' : i.running === false ? (i.copyRunning ? 'stopped now; its live copy is stopped for the restore and started again after it' : 'stopped now') : 'docker did not answer'})`);
  return `Other instances on this manager share it: ${names.join(', ')}. Each one docker shows running when the restore starts is stopped`;
}

export function restoreConfirmLines(file: string, sharers: string): string[] {
  const moved = file.startsWith('moved-') ? " This backup was made for a move: restoring it makes this machine's database the main, with a generation above the file's and this database's." : '';
  return [
    `Restore "${file}"?${moved}`,
    `The bot must be in Maintenance or Off (its State screen); otherwise the restore is refused and nothing changes. A dump whose counts file is missing (a moved- dump has none and is allowed: the restore counts the rows in the dump itself, and compares nothing when they cannot be counted), unreadable or does not fit the dump is refused before anything changes. Restoring rewinds EVERY guild's data on this database at once. ${sharers}, and a fresh safety dump is taken under a write fence: from then until the restore ends, the database refuses every connection but the manager's, is read-only and has its sessions closed. The dump is skipped only when the database itself is missing; if it fails, nothing is restored. The database is then dropped and rebuilt from the chosen dump, and the restored claim numbers of guilds and shards are raised above the highest one the bot used before, with every restored shard claim expired, so a process that ran before the restore can no longer save over the restored data, and every shard can be taken. Right after the rebuild, every restored table is counted and compared with the dump's counts; if they differ, the bot writes nothing (its login stays blocked), the other instances stay stopped, and Running is refused until you restore a dump again (the safety dump, when one was taken, holds the database as it was) or dismiss the notice to keep the restored data. A bot in Maintenance stays online answering with its message during and after the restore; an Off bot stays stopped. When you choose Running, the bot is asked to restart and load the restored data; the State screen says whether it confirmed that, and when it did not, restart the bot by hand. If the rebuild fails, the database stays read-only and Running is refused until a restore succeeds or you dismiss the notice. Do not start the other instances from CasaOS until the restore ends: one started before the drop refuses the restore, and one started after it keeps the database read-only until a restore runs with it stopped.`,
  ];
}

export function restoreOutcome(file: string, r: Outcome<RestoreAnswer>): { ok: boolean | null; text: string } {
  if (r.ok === null) return { ok: null, text: 'No answer from the manager; the restore may still be running. Check its state before trying again.' };
  const res: RestoreAnswer = r.ok === true ? r.value : { success: false, error: r.text };
  if (res.success !== true) {
    const failed = res.error || 'Restore failed';
    return { ok: false, text: res.steps && res.steps.restored ? `${failed} The data was restored, but the lane finished WITH PROBLEMS: ${res.error || ''}` : failed };
  }
  const s = res.steps || {};
  const claims = typeof s.shardClaimsRaised === 'number' ? `${(s.guildsRaised || []).length} guild(s) raised to claim ${s.claimRaisedTo}, ${s.shardClaimsRaised} shard claim(s) raised above ${s.claimFloor}, ${s.shardClaimsExpired} restored shard claim(s) expired`
    : typeof s.shardClaimsExpired === 'number' ? `no claim number raised (none was used before), ${s.shardClaimsExpired} restored shard claim(s) expired`
      : Array.isArray(s.guildsRaised) ? `${s.guildsRaised.length} guild(s) raised to claim ${s.claimRaisedTo}` : 'no claim number raised (none was used before)';
  const c = s.counts;
  const counts = !c || typeof c !== 'object' ? ''
    : c.result === 'matched' ? `, ${c.tables} tables and ${c.rows} rows matched ${c.fromFile ? 'the counts read from the dump file itself' : "the dump's counts"}`
      : typeof c.tables === 'number' ? `, ${c.tables} tables and ${c.rows} rows restored, not compared (this moved- dump has no counts file, and the rows in it could not be counted)`
        : `, not compared (this moved- dump has no counts file, and the rows in it could not be counted), and the restored tables could not be counted (${c.text})`;
  const bot = s.botState === 'off' ? 'the bot stays off' : 'the bot stays in maintenance';
  const movedLine = typeof s.generation !== 'number' ? '' : file.startsWith('moved-')
    ? `. This machine is the main now (generation ${s.generation}); the Database screen shows whether the owner was sent a switch notice`
    : `. The database's main generation is ${s.generation} now, above the dump's and the one it had before the restore`;
  const ended = s.replacedEnded ? `. ${s.replacedEnded} is no longer recorded as the main that replaced this database` : '';
  const done = `Restore complete: ${s.preRestoreDump ? 'safety dump taken' : 'no safety dump (the database was missing)'}${counts}, ${claims}, ${bot}, stopped ${(s.stopped || []).length}, restarted ${(s.restarted || []).length}${movedLine}${ended}${res.note ? `. ${res.note}` : ''}`;
  return { ok: true, text: res.warning ? `${done} Restore finished WITH A WARNING: ${res.warning}` : done };
}

export function backUpNowOutcome(r: Outcome<{ success?: boolean; file?: string; error?: string }>): { ok: boolean | null; text: string } {
  if (r.ok === null) return { ok: null, text: "No answer from the manager, so the backup can't be confirmed; it may still be running. Check the list of backups before trying again." };
  if (r.ok === false) return { ok: false, text: r.text || 'The backup failed' };
  return r.value.success === true && r.value.file ? { ok: true, text: `Backup made: ${r.value.file}.` } : { ok: false, text: r.value.error || 'The backup failed' };
}

// The dismiss question says what dismissing keeps.
export const DISMISS_LINES = [
  'Dismiss the restore notice?',
  'Running is refused until a restore succeeds or this notice is dismissed. Dismissing keeps the data the restore left in the database as the bot\'s data.',
];

// dismissFleetRestoreError's outcomes, with the route's dismissed false said.
export function dismissOutcome(r: Outcome<{ success?: boolean; error?: string; dismissed?: boolean }>): { ok: boolean | null; text: string } {
  if (r.ok === null) return { ok: null, text: "No answer from the manager, so the dismiss can't be confirmed. Check whether it took effect before trying again." };
  const res = r.ok === true ? r.value : { success: false, error: r.text };
  if (res.success !== true) return { ok: false, text: res.error || 'Could not dismiss the restore notice' };
  return res.dismissed ? { ok: true, text: 'Restore notice dismissed.' } : { ok: true, text: 'No restore notice stood, so nothing was dismissed.' };
}

// updateDatabaseImage's question, from the preview's answer; null when the step has nothing to ask.
export function dbImageLines(p: { container?: string; from?: { image: string; version: string | null }; to?: { image: string; version: string | null }; bots?: string[]; unlisted?: string; copiesFirst?: boolean }): string[] {
  const v = (x?: { image: string; version: string | null }) => (x ? `${x.version ? `PostgreSQL ${x.version}` : 'an unread PostgreSQL version'} (${x.image.replace(/(@sha256:[0-9a-f]{12})[0-9a-f]*$/, '$1')})` : 'an unread image');
  const bots = p.bots && p.bots.length > 0 ? p.bots.join(', ') : 'this bot';
  return [
    'Update the database image?',
    `The database container ${p.container ?? ''} moves from ${v(p.from)} to ${v(p.to)}. This restarts it: ${bots} lose${p.bots && p.bots.length === 1 ? 's' : ''} the connection to the database until it answers again. Its data stays on its volume; if it does not answer within 30 seconds, it is started again on the image it ran before.`,
    ...(p.unlisted ? [`The manager can't tell which other bots use this database (${p.unlisted}); any that do lose the connection too.`] : []),
    ...(p.copiesFirst ? ['This database has copies on other machines: PostgreSQL advises updating the copies first. Each machine keeps its own image until this step runs there.'] : []),
  ];
}

// updateDatabaseImage's outcomes.
export function dbImageOutcome(r: Outcome<{ success?: boolean; error?: string; message?: string }>): { ok: boolean | null; text: string } {
  if (r.ok === null) return { ok: null, text: "No answer from the manager; can't confirm whether the database image was updated. Check the bot's log before trying again." };
  const res = r.ok === true ? r.value : { success: false, error: r.text };
  if (res.success !== true) return { ok: false, text: res.error || 'The database image was not updated' };
  return { ok: true, text: `${res.message ?? 'The database image step finished'}.` };
}

// decommissionFleetDb's question.
export const DECOMMISSION_LINES = [
  'Decommission this database?',
  "The database container and its volume on this machine are DESTROYED. A fresh safety dump is taken first under a write fence (while it runs, the database refuses every connection but the manager's, is read-only and has its sessions closed) and kept with the backups; if the fence or the dump fails, nothing is destroyed. No dump is taken when the server itself answers that it holds no database of that name and no other one, since there is nothing to dump. If anything still uses this database, it goes down until you restore that dump into a re-provisioned database, and a copy streaming from it on another machine loses its source.",
  'The instance must be stopped first.',
];

// decommissionFleetDb's outcomes.
export function decommissionOutcome(r: Outcome<{ success?: boolean; error?: string; dumpFile?: string; noDatabase?: boolean; warning?: string; envNote?: string }>): { ok: boolean | null; text: string } {
  if (r.ok === null) return { ok: null, text: 'No answer from the manager; the decommission may still be running. Check its state before trying again.' };
  const res: { success?: boolean; error?: string; dumpFile?: string; noDatabase?: boolean; warning?: string; envNote?: string } = r.ok === true ? r.value : { success: false, error: r.text };
  if (res.success !== true) return { ok: false, text: res.error || 'Decommission refused' };
  const note = res.envNote ? ` ${res.envNote}` : '';
  const none = res.noDatabase ? '; the server held no database of that name, so there was nothing to dump' : '';
  const warningEnd = note && res.warning && !/[.!?]$/.test(res.warning) ? '.' : '';
  if (res.warning) return { ok: false, text: `Database decommissioned${res.dumpFile ? `; safety dump kept: ${res.dumpFile}` : none}. ${res.warning}${warningEnd}${note}` };
  return {
    ok: true,
    text: (res.dumpFile
      ? `Database decommissioned; safety dump kept: ${res.dumpFile}.`
      : none ? `Database decommissioned${none}.`
      : "Database decommissioned; no dump was taken (its volume no longer existed - an earlier attempt's dump, if any, is in the backups list).") + note,
  };
}
