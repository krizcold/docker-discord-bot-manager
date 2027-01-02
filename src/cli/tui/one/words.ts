import { canBrowseFiles, offersDatabaseStop, offersStop, stopsLiveContainers } from '../app';
import { BackupAlert, BackupEntry, BackupFamilyStatus, Bot, botName, BotBackups, BotConfig, BotEnv, ChangesCheck, ConfigSaveAnswer, EditorVar, FleetDbView, LastWorkView, OwnerDmView } from '../api';
import { Style, textCells } from '../canvas';
import { backupTestLine, emptyBackupsText, formatBackupSize, heldLineText, keptSetDate, layoutOf, replicationLines, seedPurposeText, stateName, switchBadges, waitingRepoText } from '../dbtext';
import { lastUpdateText, STATUS_CHECK_STALE_MS } from '../format';
import { matches } from '../install';
import { dmOutcomeText } from '../../../instance/backupFiles';
import type { WorkOutcome, WorkStep } from '../../../types';

export interface Said {
  text: string;
  style: Style;
}

/** Times in one zone: a day with its minute, the same with seconds, and the time of a day alone. */
export interface Times {
  minute: (ms: number) => string;
  exact: (ms: number) => string;
  clock: (ms: number) => string;
}

const zones = new Map<string, Times>();

export function timesIn(zone: string | null): Times {
  const timeZone = zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const known = zones.get(timeZone);
  if (known) return known;
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const exact = (ms: number) => {
    if (!Number.isFinite(ms)) return 'an unknown time';
    const p = Object.fromEntries(format.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  };
  const times = { exact, minute: (ms: number) => (Number.isFinite(ms) ? exact(ms).slice(0, 16) : exact(ms)), clock: (ms: number) => exact(ms).slice(11) };
  zones.set(timeZone, times);
  return times;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const small = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
export const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const because = (text: string | null | undefined) => (text ? `: ${sentence(text)}` : '.');
/** A sentence of a present screen as it stands behind "Needs doing:". */
const said = (text: string) => small(sentence(text));
/** A migration that ended well and still left items in the old store. */
const LEFT_OUT = /The copy left out (\d+) item/;
/** A reason of the manager as it stands in brackets. */
const given = (reason: string | null | undefined) => (reason || 'no reason given').replace(/\.$/, '');

export const NO_BOT = 'You have no bot yet. Add one with A.';
export const NOT_READ = 'The list of your bots is not read now.';
export const NO_REASON = 'the manager gave no reason';

export interface Action {
  label: string;
  key: string;
  /** Of one that a later version does here: where the present program has it, when it does. */
  now?: string;
}

export const laterText = ({ label, now }: Action) => `${label}: this comes with a later version.${now ? ` ${now}` : ''}`;

const IN_MORE = 'More (9) has it now.';
/** What can be done with a bot, here or in a later version. */
export const ACTIONS = {
  add: { label: 'Add a bot', key: 'a' },
  backup: { label: 'Back up now', key: 'b' },
  change: { label: 'Change it', key: 'c', now: IN_MORE },
  site: { label: 'Turn on the dev site', key: 'd' },
  restart: { label: 'Restart', key: 'e' },
  fill: { label: 'Fill it in', key: 'f' },
  hide: { label: 'Not needed', key: 'h' },
  conceal: { label: 'Hide this', key: 'h' },
  file: { label: 'Get it as a file', key: 'k' },
  log: { label: 'Another log', key: 'l' },
  itsLog: { label: 'Its log', key: 'l' },
  rename: { label: 'Rename or move', key: 'm', now: 'Files (8) has it now.' },
  restore: { label: 'Restore it', key: 'r', now: IN_MORE },
  start: { label: 'Start', key: 's' },
  again: { label: 'Try again', key: 't' },
  update: { label: 'Update', key: 'u' },
  stop: { label: 'Stop', key: 'x' },
  typed: { label: 'Change what I typed', key: 'c' },
} satisfies Record<string, Action>;

// How a bot is

const WORK: Record<string, string | undefined> = {
  start: 'starting', stop: 'stopping', restart: 'restarting', build: 'building', update: 'updating', delete: 'being removed', restore: 'restoring', backup: 'backing up', changes: 'saving', add: 'being added',
};
export const workWord = (op: string) => WORK[op] ?? 'busy with its data';
export const workNow = (op: string) => `${workWord(op)}${WORK[op] ? ' now' : ''}`;

const good = (text: string): Said => ({ text, style: 'good' });
const warn = (text: string): Said => ({ text, style: 'warn' });
const bad = (text: string): Said => ({ text, style: 'bad' });

const unknown = (bot: Bot, now: number) => !bot.status || !bot.statusCheckedAt || !(now - Date.parse(bot.statusCheckedAt) <= STATUS_CHECK_STALE_MS);
const paused = (bot: Bot) => bot.status === 'running' && bot.maintenance?.state === 'maintenance' && bot.maintenance.settled === true;

/** The second line of a bot on the left. */
export function leftWord(bot: Bot, now: number): Said {
  if (bot.activeOp) return { text: workNow(bot.activeOp), style: 'accent' };
  if (waitsForOnline(bot)) return { text: 'not online yet', style: 'accent' };
  if (bot.backupRunning) return { text: workNow('backup'), style: 'accent' };
  if (unknown(bot, now)) return warn("can't confirm");
  if (stopsLiveContainers(bot)) return warn('partly running');
  if (bot.status === 'error') return bad('failed');
  if (bot.status === 'stopped') return bot.updateAvailable ? warn('stopped, update waiting') : { text: 'stopped', style: 'muted' };
  if (bot.status !== 'running') return warn(`${bot.status} now`);
  const said = bot.report;
  if (paused(bot)) return warn('in maintenance');
  if (said?.state === 'held') return warn('needs you');
  if (said?.state === 'waiting' || said?.state === 'starting') return warn(said.state);
  if (said && !said.state) return warn('running, not heard from');
  return bot.updateAvailable ? warn('running, update waiting') : good('running');
}

// The last work

/** Whether the containers run and the manager waits until the bot says that it is online. */
export const waitsForOnline = (bot: Bot) => !!bot.lastWork?.waits || !!bot.onlineWait;

const KINDS = ['start', 'stop', 'restart', 'build', 'update', 'backup', 'changes', 'add'];
const noun = (kind: string) => (kind === 'changes' ? 'save' : kind === 'add' ? 'adding' : KINDS.includes(kind) ? kind : 'work');

/** The last work as this screen tells it: of a save that broke off in its store the manager notes a failure, while its text can't confirm what is saved. */
function lastOf({ lastWork: work }: Bot): LastWorkView | null {
  if (work?.kind !== 'changes' || work.outcome !== 'bad' || !work.text.startsWith("Can't confirm which")) return work ?? null;
  return { ...work, outcome: 'unsure', steps: [] };
}

/** The outcome of the last work while nobody has seen it. One that the manager began itself is told only when it did not end well. */
export function untold(bot: Bot): LastWorkView | null {
  const work = lastOf(bot);
  return !work || work.waits || work.seen || (work.outcome === 'good' && work.by !== 'person') ? null : work;
}

/** The last work when it failed or its end can't be confirmed, and the bot has not come online since, which would settle it. */
export function workTrouble(bot: Bot): LastWorkView | null {
  const work = lastOf(bot);
  if (!work || work.waits || work.outcome === 'good') return null;
  const came = bot.status === 'running' && bot.report?.state === 'online';
  return came && (work.kind === 'start' || work.kind === 'restart' || (work.kind === 'changes' && !bot.pendingApply) || (work.kind === 'update' && work.outcome === 'unsure')) ? null : work;
}

const troubleText = ({ kind, outcome }: LastWorkView) => (outcome === 'bad' && kind === 'add' ? 'its adding did not end well' : outcome === 'bad' && kind === 'changes' ? 'its last save of settings did not end well' : outcome === 'bad' ? `its last ${noun(kind)} failed` : `the manager can't confirm how its last ${noun(kind)} ended`);

const ENDED: Record<WorkOutcome, string> = { good: 'it ended well', bad: 'it failed', unsure: "can't confirm how it ended" };

/** What Activity shows in place of the bot's own log. */
export function otherLogText(bot: Bot, which: 'last' | 'failed', times: Times): string {
  const { kind, endedAt } = which === 'failed' ? bot.failedWork! : bot.lastWork!;
  const of = `its ${noun(kind)}, ${times.minute(Date.parse(endedAt))}`;
  return which === 'failed' ? `the last failure: ${of}` : `the last work: ${of}, ${ENDED[lastOf(bot)!.outcome]}`;
}

/** What Try again would do; null when nothing failed that can be done again from here. */
export function againKind(bot: Bot): string | null {
  const { lane, cutOp } = bot;
  if (lane?.op === 'delete') return null;
  const kind = workTrouble(bot)?.kind ?? lane?.op ?? (cutOp && !cutOp.unknown ? cutOp.op : undefined) ?? (bot.status === 'error' ? 'start' : '');
  return canAddAgain(bot) ? 'add' : KINDS.includes(kind) && kind !== 'add' ? kind : null;
}

/** Whether what was typed for the bot can still be changed: its add is not done, and no removal of it was begun. */
export const canChangeTyped = ({ adding, lane }: Bot) => !!adding && lane?.op !== 'delete';
/** Whether the manager can go on with an add that did not end well, as the form stands in it. */
export const canAddAgain = (bot: Bot) => canChangeTyped(bot) && !bot.adding!.mixed;

/** That the add of the bot is not done, once nothing works on it any more; null when it is done or the bot is to be removed. `failed` is what failedWork says. */
function notAdded(bot: Bot, failed: string | null): string | null {
  if (!bot.adding || !canChangeTyped(bot) || bot.activeOp || waitsForOnline(bot)) return null;
  const trouble = workTrouble(bot);
  const { lane, cutOp } = bot;
  const why = bot.adding.mixed ? "can't confirm that all of the changed form was saved" : 'not all that its form holds is in use';
  if (!trouble && failed && (lane?.op ?? (cutOp?.unknown ? undefined : cutOp?.op)) !== 'add') return `${failed} Its adding is not done${bot.adding.mixed ? `: ${why}` : ''}.`;
  return !trouble ? `its adding is not done: ${why}.` : trouble.kind === 'add' ? `${troubleText(trouble)}${bot.adding.mixed ? `, and ${why}` : ''}.` : `${troubleText(trouble)}, and its adding is not done.`;
}

/** The work that a request with this mark began, open or ended, as the list tells. */
export const begunBy = ({ chain, lastWork }: Bot, request: string | undefined) => (request === undefined ? undefined : [chain, lastWork].find((work) => work?.request === request));

const DOING: Record<string, string | undefined> = {
  start: 'Starting', stop: 'Stopping', 'stop-database': 'Stopping the database of', restart: 'Restarting', build: 'Building', update: 'Updating', backup: 'Backing up', changes: 'Saving the settings of', add: 'Adding',
};
export const doingText = (kind: string, name: string) => `${DOING[kind] ?? 'Working on'} ${name}`;

/** How a work ended, as the bot's place shows it. */
export interface End {
  id: string;
  kind: string;
  outcome: WorkOutcome;
  text: string;
  steps: WorkStep[];
  /** The manager holds no outcome of it: it refused the request, or its answer was lost. */
  local?: true;
}

/**
 * How the last move of the bot's data ended, while nobody has seen it. Its stored text is not quoted: it tells of the state of that day and
 * names keys of the present program.
 */
export function untoldMove(bot: Bot, times: Times): End | null {
  const { migrateLast: last } = bot;
  if (!last?.at || last.seen || bot.migrate) return null;
  const data = `the data of ${botName(bot)}`;
  const [to, at] = [last.to === 'file' ? 'files' : 'a database', times.minute(Date.parse(last.at))];
  const end = { id: last.at, kind: 'migrate', steps: [] };
  if (last.outcome !== 'done') return { ...end, outcome: 'bad', text: `The move of ${data} to ${to} failed on ${at}. More (9) has the reason.` };
  const left = Number(LEFT_OUT.exec(last.text ?? '')?.[1] ?? 0);
  const stay = left ? ` ${plural(left, 'item')} could not be placed there and ${left === 1 ? 'stays where it was' : 'stay where they were'}.` : '';
  return { ...end, outcome: 'good', text: `${capital(data)} was moved to ${to} on ${at}.${stay} More (9) has the whole text.` };
}

const OLD_KEY = /\b[A-Z] (Apply|Build|Config|Console|Database|Env|Restart|Start|State|Stop|Update)\b/;

/** What a bot said about itself, without the sentences that name keys of the present program. */
export function withoutKeys(text: string): string {
  if (!OLD_KEY.test(text)) return text;
  return [...text.split(/(?<=[.!?])\s+/).filter((s) => !OLD_KEY.test(s)), 'More (9) has the whole text.'].join(' ');
}

/** An update is told in the words of this screen, since the manager's name keys of the present one. */
export function endTexts({ kind, outcome, text, steps, local }: End, name: string): { title: string; said: string | null } {
  // A sentence that begins with the bot's name keeps it as it is written.
  if (kind !== 'update' || local) return { title: text.startsWith(name) ? withoutKeys(text) : capital(withoutKeys(text)), said: null };
  const back = steps.some((s) => s.id === 'back' && s.state === 'done');
  // An update of a bot that does not run has no start; one whose end a cut manager stored later has no steps at all.
  const good = steps.some((s) => s.id === 'start') ? `${name} was updated.` : steps.length ? `The new version of ${name} is built. Its next start uses it.` : `The update of ${name} ended well.`;
  const title = outcome === 'good' ? good : outcome === 'unsure' ? `Can't confirm how the update of ${name} ended.`
    : back ? `The update of ${name} failed, and the version before it runs again.` : `The update of ${name} failed.`;
  return { title, said: `What the manager said: ${text}` };
}

/** The one line of a work that ended well. The name of a backup's file says nothing that its row does not. */
export const lineText = (text: string) => text.replace(/( is made): \S+/, '$1.');

/** How the bot is now, as a sentence of its own. */
export const nowText = (bot: Bot, now: number) => `Now: ${small(sentence(runsText(bot, now).text))}`;

export const namesText = (names: string[]) => [names.slice(0, -1).join(', '), ...names.slice(-1)].filter(Boolean).join(' and ');

/** The bots that lose the database with this one; empty for none. */
export function usersText(bot: Bot, nameOf: (id: string) => string): string {
  if (!bot.fleetDb) return '';
  if (!bot.databaseUsers) return "Can't confirm whether other bots on this machine use this database too.";
  const names = bot.databaseUsers.map(nameOf);
  if (!names.length) return '';
  return names.length === 1 ? `Another bot uses this database and loses it meanwhile: ${names[0]}.` : `${names.length} other bots use this database and lose it meanwhile: ${namesText(names)}.`;
}

/** What a stop or a restart of the bot loses; empty when it told of nothing that it could not save. */
export function unsavedText(bot: Bot, does: string): string {
  const { maintenance: order } = bot;
  const held = order && order.state !== 'running' && bot.status === 'running' ? order.held : null;
  if (held?.state === 'no') return `${botName(bot)} has changes it could not save yet (${plural(Number(held.guilds) || 0, 'server')}, ${plural(Number(held.files) || 0, 'file')}). ${does} it now loses them.`;
  return held?.state === 'unknown' ? `Can't confirm that ${botName(bot)} saved every change it holds. ${does} it now loses what it has not saved.` : '';
}

/** What the database of this bot is called in a sentence about the bot. */
export const itsDatabase = (bot: Bot) => (!bot.fleetDbReplica ? 'its database' : bot.fleetDb ? 'its databases' : 'its copy of the database');

export function stopText(bot: Bot, withDatabase: boolean, nameOf: (id: string) => string): string {
  const { fleetBackup: backups } = bot;
  const family = backups?.main ?? backups?.copy;
  const live = stopsLiveContainers(bot) ? 'It should be stopped, but a part of it still runs, and Stop takes that down too. ' : '';
  const data = !bot.fleetDb && !bot.fleetDbReplica ? ''
    : withDatabase ? ` ${[`${capital(itsDatabase(bot))} ${bot.fleetDb && bot.fleetDbReplica ? 'stop' : 'stops'} too, and nothing is backed up until then.`, usersText(bot, nameOf)].filter(Boolean).join(' ')}`
      : family?.enabled && !family.skip && bot.databaseUp === true ? ' Its backups go on.' : '';
  return [`${live}${botName(bot)} goes offline and stays off until you start it.${data}`, unsavedText(bot, 'Stopping')].filter(Boolean).join('\n\n');
}

export function stopDatabaseText(bot: Bot, nameOf: (id: string) => string): string {
  const its = itsDatabase(bot);
  const both = !!bot.fleetDb && !!bot.fleetDbReplica;
  const state = both ? 'but a database of it does.' : bot.databaseUp === 'restarting' ? `and docker keeps restarting ${its}.` : bot.databaseUp === 'paused' ? `and ${its} is paused in docker.` : `but ${its} does.`;
  return [`${botName(bot)} does not run, ${state}`, usersText(bot, nameOf), `Stop ${its} too? Nothing is backed up until the bot is started.`].filter(Boolean).join('\n\n');
}

export function updateQuestion(bot: Bot): string {
  const name = botName(bot);
  const what = bot.updateAvailable ? `${bot.behindBy ? `${plural(bot.behindBy, 'change')} ${bot.behindBy === 1 ? 'waits' : 'wait'}.` : 'An update waits.'}`
    : `${bot.updateCantConfirm ? "Can't confirm whether an update waits." : 'No update is known.'} The manager gets the newest version and builds it.`;
  const online = bot.report?.state === 'online';
  const back = online ? ' If the new version does not come online, the manager puts the present one back.' : '';
  const goes = bot.status !== 'running' ? `${name} is stopped and stays stopped. Its next start uses the new version.`
    : bot.maintenance?.state === 'off' ? `The new version is built, and the next start of ${name} uses it.`
      : `${name} ${online ? 'stays online' : 'goes on as it is'} while the new version is built and is offline while that one starts.${back}`;
  return [`${what} ${goes} Its data and settings stay.`, bot.maintenance?.state === 'off' ? '' : unsavedText(bot, 'Updating')].filter(Boolean).join('\n\n');
}

const families = (bot: Bot) => [bot.fleetBackup?.main, bot.fleetBackup?.copy].filter((f): f is BackupFamilyStatus => !!f);

/** The backups of both databases; of one that the manager gives no status for, what its record still holds. */
const recorded = (bot: Bot) => (['main', 'copy'] as const).map((id): BackupFamilyStatus => {
  const alert = (kind: string) => bot.fleetBackupAlerts?.[`${id}:${kind}`];
  return bot.fleetBackup?.[id] ?? { family: id, test: bot.fleetBackupTests?.[id]?.last, alerts: { dumps: alert('dumps'), test: alert('test'), down: alert('down') } };
});
const alertsOf = (bot: Bot) => [...recorded(bot).flatMap((f) => Object.values(f.alerts ?? {})), ...Object.values(bot.fleetCopyAlerts ?? {})].filter((a): a is BackupAlert => !!a);

function runsText(bot: Bot, now: number): Said {
  if (bot.activeOp) return { text: capital(workNow(bot.activeOp)), style: 'accent' };
  if (unknown(bot, now)) return warn("Can't confirm whether it runs");
  if (stopsLiveContainers(bot)) return warn('Stopped, but a part of it still runs');
  if (bot.status === 'error') return bad('Not running: its last start or work failed');
  if (bot.status === 'stopped') {
    const backups = bot.fleetBackup?.main ?? bot.fleetBackup?.copy;
    return warn(`Stopped${bot.databaseUp === false ? ', nothing is backed up until you start it' : bot.databaseUp === true && backups?.enabled && !backups.skip ? ', its backups go on' : ''}`);
  }
  if (bot.status !== 'running') return warn(`${capital(bot.status!)} now`);
  if (paused(bot)) return warn('In maintenance');
  const said = bot.report;
  if (!said) return good('Running');
  if (said.state === 'online') return good('Running and online');
  if (said.state === 'starting') return warn('Started, not online yet');
  if (said.state === 'waiting') return warn(`It runs but waits${said.detail ? `: ${withoutKeys(said.detail).replace(/[.\s]+$/, '')}` : ''}`);
  if (said.state === 'held') return warn('It runs but gave up');
  return warn("Running; can't confirm that it is online");
}

/** The manager also forgets the commit of a bot that was built, when a build or an update of it is cut off: a sign of one leaves it open. */
export function neverBuilt(bot: Bot): boolean {
  const { lane, cutOp, lastUpdate } = bot;
  if (bot.lastBuiltCommit || canBrowseFiles(bot) || lastUpdate || cutOp?.unknown) return false;
  return ![lane?.op, cutOp?.op].some((op) => op === 'build' || op === 'update');
}

function versionParts(bot: Bot): string[] {
  if (bot.sourceType === 'docker-image') return [`, image ${bot.imageRef || 'unknown'}`];
  if (neverBuilt(bot)) return [', not built yet'];
  const version = bot.lastBuiltCommit ? `, version ${bot.lastBuiltCommit.slice(0, 7)}` : ", can't confirm its version";
  if (bot.updateCantConfirm) return [version, ", can't confirm whether an update waits"];
  return bot.updateAvailable || !bot.lastBuiltCommit ? [version] : [version, ', up to date'];
}

function backupPart(bot: Bot, times: Times): string {
  const known = families(bot);
  if (!known.length) return '';
  if (known.some((f) => f.listError)) return ", can't confirm its last backup";
  const at = known.map((f) => f.lastAt).filter((t): t is number => typeof t === 'number');
  return at.length ? `, last backup ${times.minute(Math.max(...at))}` : ', no backup yet';
}

/** The line under the top line, in at most `room` cells; a part that does not fit is left out whole. */
export function stateLine(bot: Bot, now: number, times: Times, room: number): Said {
  const { text, style } = runsText(bot, now);
  const line = [...versionParts(bot), backupPart(bot, times)].reduce((all, part) => (textCells(all + part) <= room ? all + part : all), text);
  return { text: line, style };
}

// What a bot needs

export interface Need {
  /** Its place in the order of urgency, 1 first. */
  rank: number;
  /** The part or the place that holds it. */
  part: 'settings' | 'backups' | 'activity' | 'updates' | 'web' | 'modules' | 'more';
  text: string;
  /** Its longest text where a count in it changes by news: the buttons behind it stand where that one ends. */
  room?: string;
  buttons: Action[];
  /** A state that is no trouble, so the line does not call it something to do. */
  plain?: true;
}

// The words of the Database screen, which the manager makes in src/instance/fleetSwitch.ts, fleetJoin.ts, switchSql.ts and fleetCopyWatch.ts.

function untoldText(dm: OwnerDmView | undefined): string | null {
  if (!dm || dm.state === 'posted' || dm.state === 'repeat') return null;
  if (dm.state === 'unsupported') return "this bot's build cannot message the owner, so the owner was not told.";
  if (dm.state === 'failed') return `the message to the owner was not posted (${given(dm.error)}); the manager tries again every hour.`;
  return `whether the message to the owner was posted can't be confirmed (${given(dm.error)}); the manager sends it again within an hour, and the bot drops a repeat.`;
}

function replacedTexts({ blockError, off, dm }: NonNullable<FleetDbView['replacedBy']>): Array<string | null> {
  const again = 'The manager asks it again every 5 minutes and puts it in Off once';
  return [
    blockError ? `the login could not be blocked (${given(blockError)}); the manager tries again every 5 minutes.` : null,
    !off || (off.state === 'off' && off.held) ? null
      : off.state === 'off' ? "the bot is Off here. Its build has no maintenance hook, so the manager can't confirm whether it held changes it could not save; any it held were dropped at the stop."
        : off.state !== 'held' ? `the manager could not put the bot in Off yet (${given(off.error)}); it tries again every minute, and the bot's database login stays blocked.`
          : off.held?.state === 'no' ? `the bot runs in Maintenance here with its login blocked: it reports ${off.held.guilds ?? 0} guild(s) and ${off.held.files ?? 0} file(s) of changes it could not save, and Off would drop them. ${again} nothing is left.`
            : `the bot runs in Maintenance here with its login blocked: it could not confirm that it saved every change it holds, and Off would drop what it holds. ${again} it confirms.`,
    untoldText(dm),
  ];
}

function moveTexts(bot: Bot): Array<string | null | undefined> {
  const { handover: move, retiringAt } = bot.fleetDb ?? {};
  const title = (badge: string) => switchBadges(bot).find((b) => b.text === badge)?.title;
  const over = title('Handed over');
  const waits = title('Receiving');
  return [
    over ? (move?.mode === 'stream' ? said(over) : `a move is recorded: ${over}.`) : null,
    move?.lastError && said(move.lastError),
    move?.rejoinError && !retiringAt && !move.rejoinCancelledAt ? said(move.rejoinError)
      : move?.rejoinOwed ? `the rebuild of this machine as a copy of ${move.machine ?? 'another machine'} has not started. The manager tries it once 30 minutes have passed since the push finished, or press Rejoin as a copy.` : null,
    waits && said(waits),
  ];
}

function joinTexts({ fleetDb, fleetDbReplica: copy, fleetJoin: join }: Bot): Array<string | null | undefined> {
  const code = "press Join with the current main's join code on the Database screen.";
  if (!join) return fleetDb || !copy ? [] : [`this machine holds a live copy of ${copy.primaryHost}:${copy.primaryPort}'s database and no join code, so the manager has no database list for the bot and does not start it; ${code}`];
  const why = join.pending?.error;
  return [
    join.pending && `this machine's own database was replaced by the one on ${join.machine} (${join.host}:${join.port}), and the bot's database list is not written yet${why ? ` (${given(why)})` : ''}, so the bot does not start; ${code}`,
    join.addressesError && said(join.addressesError),
  ];
}

function offerText({ addressesPush: offer, lastStartAt = 0 }: Bot): string | null {
  if (!offer) return null;
  if (offer.state === 'pending') return `the manager can't confirm that the running bot took its new database list (${given(offer.error)}); it sends the list again every minute until the bot answers.`;
  // The record stays after the start that gave the bot the list.
  if (lastStartAt > Date.parse(offer.at ?? '')) return null;
  const next = 'it uses the list from its next start (Apply or Restart on the bot screen).';
  return offer.state === 'unsupported' ? `this bot's build does not take a new database list while it runs, so ${next}` : `the bot refused its new database list (${given(offer.error)}); ${next}`;
}

function dataTroubles(bot: Bot, times: Times): string[] {
  const out: string[] = [];
  const db = bot.fleetDb;
  const move = db?.handover;
  const order = bot.maintenance;
  const restore = bot.fleetBackup?.restoreError || bot.fleetRestoreError?.text;
  for (const f of recorded(bot)) if (f.alerts?.down) out.push(`its database does not run, and the manager could not start it${because(f.down?.error)}`);
  if (restore) out.push(`its last restore did not finish${because(restore)}`);
  if (db?.mainConflict) out.push(`this machine and ${db.mainConflict.machine ?? 'another one'} both hold its main database.`);
  if (db?.mainConflict?.blockError) out.push(`the bot's login here could not be blocked (${given(db.mainConflict.blockError)}), so bots may still write to this database.`);
  if (db?.replacedBy) out.push(`${db.replacedBy.machine ?? 'another machine'} has its main database now; the one here is old.`);
  if (db?.pushBroken || bot.fleetDbReplica?.takeover || (move && (move.mode === 'stream' ? move.phase === 'waiting' : move.phase !== 'done'))) out.push('the move of its main database did not finish.');
  const seed = bot.fleetDbReplicaSeed;
  const { held, stopped } = bot.fleetCopyAlerts ?? {};
  for (const alert of [held, stopped]) if (alert) out.push(alert.text ? small(sentence(alert.text)) : 'the copy of its database on this machine needs you.');
  // The message about a copy that is gone tells of the same stop, with its reason.
  if (seed?.parked === true && !(seed.lastError && stopped?.text?.includes(seed.lastError))) {
    out.push(`${small(seedPurposeText(seed.purpose, seed.auto, seed.rebuildCause))} stopped${seed.phase ? ` during ${seed.phase}` : ''}${because(seed.lastError)}`);
  }
  const fence = bot.fenceStuck || Object.values(bot.fleetFenceStuck ?? {}).map((f) => f.text ?? NO_REASON).join('; ');
  if (fence) out.push(`its database takes no changes${because(fence)}`);
  if (bot.keptOp && !bot.activeOp) out.push(`a change of its earlier data did not finish${because(bot.keptOp.lastError)}`);
  if (bot.maintenanceDrift) out.push(sentence(bot.maintenanceDrift));
  if (order && !order.settled && bot.activeOp !== 'maintenance') out.push(`the manager can't confirm that it is set to ${stateName(order.state)}${because(order.lastError)}`);
  if (order?.settled && order.state === 'running' && order.hook === 'not-sent') {
    out.push('the bot was stopped when its state was set to Running, so nothing was sent to it; its data folder says maintenance, so it boots in maintenance and leaves it when you choose Running again while it runs.');
  }
  const unsaved = order?.held?.state === 'yes' ? '' : heldLineText(order?.held);
  // While the manager works on the bot, what it has only begun is no trouble yet.
  const begun = bot.activeOp || !db ? [] : [
    ...(db.replication?.disablingSince ? replicationLines({ ok: true, value: { replication: { enabled: true, disablingSince: db.replication.disablingSince } } }, times.minute) : [])
      .filter((l) => l.error).map((l) => said(l.text)),
    db.replication && !db.replication.disablingSince && db.replication.slotWalKeepMb === undefined && 'setting up its database for copies on other machines did not finish, so a new machine may not be able to join it.',
    db.retiringAt && `a removal of this database began on ${times.minute(Date.parse(db.retiringAt))} and has not finished.`,
  ];
  const old = db?.formerMain;
  const more = [
    ...begun, ...moveTexts(bot), ...joinTexts(bot), offerText(bot), ...(db?.replacedBy ? replacedTexts(db.replacedBy) : []), untoldText(db?.mainConflict?.dm), unsaved && said(unsaved), bot.fleetDbPinsWarning && said(bot.fleetDbPinsWarning),
    db?.noStart && 'this database could not start when a restore set it aside.',
    old?.checkError && `the manager can't check the old main ${old.machine}${old.checkError.kind === 'cert' ? ` any more: it shows another certificate than the join code kept here (${given(old.checkError.reason)}), as it does after it was rebuilt as a copy or its certificate was replaced`
      : ': the join code kept from it does not read (it no longer decrypts or decodes)'}. If ${old.machine} runs again as a main, choose Off for the bot in its manager.`,
  ];
  return [...out, ...more.filter((text): text is string => !!text)];
}

function noticeText(n: FleetDbView['switchNotice'], times: Times): string | null {
  if (!n || n.state === 'not-owed') return null;
  const of = `switch notice for generation ${n.generation}`;
  const at = times.minute(n.triedAt ?? NaN);
  if (n.waiting) return 'the switch notice waits until the bot runs and its state is Running.';
  if (n.tie) return `the bot answered the request for a ${of} on ${at}: ${given(n.error)}.`;
  if (n.state === 'already') return null;
  if (n.state === 'sent') return n.channel === 'failed' || n.pinned === false ? `the owner was sent a ${of} on ${at}.${n.note ? ` ${sentence(n.note)}` : ''}` : null;
  if (n.state === 'refused') return `the bot did not post the ${of} (${given(n.error)}).`;
  if (n.state === 'unsupported') return "this bot's build has no switch-notice hook, so the owner got no message about this switch.";
  if (n.state === 'unknown') return `whether the ${of} was posted can't be confirmed (${given(n.error)}).`;
  return `the ${of} is not sent yet (${n.error ? given(n.error) : 'not tried yet'}).`;
}

const DAY_MS = 24 * 3_600_000;

/** What waits, failed or can't be confirmed about its data, where the bot itself goes on. */
function dataNotes(bot: Bot, times: Times): string[] {
  const { fleetDb: db, fleetDbReplica: copy, fleetJoin: join, fleetBackup: backup, keptLast } = bot;
  const day = (ms: number) => times.minute(ms).slice(0, 10);
  const skipped = (scoped: boolean | null, skip?: BackupFamilyStatus['skip']) => said(emptyBackupsText({ enabled: true, scoped, main: { skip } }).replace('No backups. ', ''));
  const plain = (db?.replication?.keptPlain ?? db?.keptPlain ?? []).length;
  const dumps = copy?.rebuildDumps?.slice(-3) ?? [];
  const from = join?.readFrom;
  const sameHost = from?.host?.toLowerCase() === join?.host?.toLowerCase() && from?.port === join?.port;
  const read = from && `the list of the databases was last read from ${sameHost ? `${from.host}:${from.port}` : `${from.machine} (${from.host}:${from.port})`} on ${times.minute(join?.addressesReadAt ?? NaN)}, which answered as the main`;
  const out = [
    ...families(bot).flatMap((f) => {
      const off = f.enabled === false;
      const known = f.skip === 'kept' ? bot.keptOp : (f.skip === 'aside' || f.skip === 'notice') && (backup?.restoreError || bot.fleetRestoreError);
      return [
        f.skip && f.skip !== 'seed' && !off && !known && skipped(f.skip !== 'scope', f.skip),
        f.paused && !f.down && !off && bot.status === 'running' && !bot.activeOp && 'the database container is not running, so no backup is taken; nothing can change in it while it is stopped.',
      ];
    }),
    db && backup?.enabled !== false && (backup?.scoped === false || backup?.scoped === null) && skipped(backup.scoped),
    ...recorded(bot).map((f) => f.test?.result === 'passed' && f.test.text && said(backupTestLine(f, times.minute).text)),
    ...alertsOf(bot).map((a) => {
      const text = ['failed', 'unknown', 'unsupported'].includes(a.dm ?? '') && dmOutcomeText(a as Parameters<typeof dmOutcomeText>[0]);
      return text && (a === bot.fleetCopyAlerts?.rebuilt ? `the copy was rebuilt automatically (the run started ${times.minute(a.since ?? NaN)}). ${text}` : said(text));
    }),
    noticeText(db?.switchNotice, times),
    copy?.autoRebuildHeldAt && `automatic rebuilding is off for this copy since a rebuild was cancelled or dismissed on ${day(Date.parse(copy.autoRebuildHeldAt))}.`,
    dumps.length === 3 && dumps[2] - dumps[0] <= DAY_MS && `3 automatic rebuilds took a safety dump of this copy since ${day(dumps[0])}, and no more start until a Re-seed in its manager.`,
    read && (sameHost ? `${read} with another certificate than the join code names. Join with the current main's join code changes the code.` : `${read}. The join code still names ${join?.host}:${join?.port}; Join with the current main's join code changes that.`),
    plain > 0 && `the database keeps admitting connections without TLS from ${plain} address(es) that the bot may still use on its old URL, until a start finds none of them connected that way.`,
    keptLast?.outcome === 'failed' && `kept data, last, at ${keptSetDate(keptLast.at)}: ${sentence(keptLast.text || NO_REASON)}`,
  ];
  return [...new Set(out.filter((text): text is string => !!text))];
}

/** Whether the last update did not end with the new version online. */
const updateFailed = ({ lastUpdate: last }: Bot) => !!last && last.result !== 'updated';
/** The dev site's next address, when a build would change the one it has. */
function siteMoves({ devSite: site, devSiteChoice }: Bot): string | null {
  if (!site || site.place !== 'served' || site.unread || devSiteChoice || site.missing.length || !site.url || !site.next) return null;
  return site.url === site.next ? null : site.next;
}

/** Whether the last work is the one that a restart of the manager cut, or came after it: the manager stored the outcome of the cut one before that. */
const cutIsTold = ({ cutOp, lastWork }: Bot) => !!cutOp && !cutOp.unknown && cutOp.startedAt !== undefined && Date.parse(lastWork?.startedAt ?? '') >= Date.parse(cutOp.startedAt);

/** `hidden`: a person hid how the last work ended. */
function failedWork(bot: Bot, now: number, hidden = false): string | null {
  const { lane, cutOp } = bot;
  if (bot.activeOp) return null;
  if (lane?.op === 'delete') return 'removing it did not finish, and nothing else can be done with it before that.';
  const trouble = workTrouble(bot);
  if (trouble) return hidden ? null : `${troubleText(trouble)}.`;
  if (lane && (lane.interrupted || (lane.ended && bot.status !== 'running'))) return `its last ${noun(lane.op ?? '')} did not finish.`;
  if (cutOp?.unknown) return "the manager can't read what it did with it last, so it can't confirm how that ended.";
  if (cutIsTold(bot)) return null;
  if (cutOp) return `the manager restarted during its last ${noun(cutOp.op ?? '')}, so it can't confirm how that ended.`;
  if (bot.status !== 'error') return null;
  return unknown(bot, now) ? "its last start or work failed or was cut off, and the manager can't confirm whether it runs." : 'it is not running, and its last start or work failed.';
}

const PUT_INTO_USE = 'Put it into use';
/** What the button that puts a waiting change into use is called, by what that needs. */
export const useLabel = (check: ChangesCheck | undefined) => (check?.need === 'build' ? PUT_INTO_USE : ACTIONS.restart.label);
/** Every label of the button that restarts a bot. */
export const USE_LABELS = [ACTIONS.restart.label, PUT_INTO_USE];

/** What the present form of the settings files saved, in the words of this screen. */
export function filesSavedText(name: string, { needsUpdate, mountsUnknown, notApplied, warning }: ConfigSaveAnswer): string {
  const done = `The settings files of ${name} are saved`;
  const text = needsUpdate ? `${done}. They come into use once the bot is built again.` : mountsUnknown ? `${done}. Can't confirm that a restart is enough to use them.`
    : warning ? `${done}, but can't confirm whether the bot runs with them.` : notApplied ? `${done}. The running bot uses them after a restart.` : `${done}. The bot uses them from its next start.`;
  return text;
}

/** Whether the dev site can stand here and does not. False too where that can't be told: a bot that still runs with older values may have it. */
export function siteIsOff({ devSite: site, devSiteChoice, pendingApply }: Bot): boolean {
  if (!site || site.place !== 'served' || site.unread || devSiteChoice === 'none' || pendingApply) return false;
  return site.missing.length > 0 || !site.url;
}

/** The needed settings that have no value, and those whose stored value can't be read, by their names on this screen. */
export interface Lacking {
  missing: string[];
  lost: string[];
  /** What else the present screens warn of over these settings and files. */
  notes?: string[];
}

const others = (names: string[]) => (names.length > 1 ? `, and ${plural(names.length - 1, 'other setting')} too` : '');

/** What a bot needs, the most urgent first. */
export function needsOf(bot: Bot, now: number, times: Times, { missing, lost, notes = [] }: Lacking = { missing: [], lost: [] }, hidden = false): Need[] {
  const out: Need[] = [];
  const add = (rank: number, part: Need['part'], text: string, ...buttons: Action[]) => out.push({ rank, part, text, buttons });
  const A = ACTIONS;
  if (bot.migrate?.phase === 'waiting') add(1, 'more', `the move of its data waits for you${because(bot.migrate.text)}`);
  if (bot.status === 'running' && bot.report?.state === 'held') add(1, 'settings', `it gave up${because(bot.report.detail && withoutKeys(bot.report.detail))} Put that right, then restart it.`, A.restart);
  for (const text of dataTroubles(bot, times)) add(2, 'backups', text);
  const failed = failedWork(bot, now, hidden);
  const trouble = workTrouble(bot);
  const undone = notAdded(bot, failed);
  if (undone) add(3, 'activity', undone, ...(canAddAgain(bot) ? [A.again] : []), A.typed, ...(trouble ? [A.itsLog] : []));
  else if (failed) add(3, 'activity', failed, ...(againKind(bot) ? [A.again] : []), ...(trouble ? [A.itsLog, A.conceal] : []));
  if (missing.length) add(4, 'settings', `its ${missing[0]} is missing${others(missing)}.`, A.fill);
  if (lost.length) add(4, 'settings', `its ${lost[0]} can't be read any more${others(lost)}. Enter it again.`, A.fill);
  for (const text of notes) add(4, 'settings', text);
  if (bot.pendingApply && bot.status === 'running') add(5, 'settings', 'a saved change waits for a restart.', A.restart);
  for (const f of recorded(bot)) {
    if (f.alerts?.dumps) add(6, 'backups', `no backup has worked since ${times.minute(f.failingSince ?? f.alerts.dumps.since ?? NaN)}${because(f.lastError)}`, A.backup);
    if (f.alerts?.test) add(6, 'backups', `its newest backup was tried out and does not work${because(f.test?.text)}`, A.backup);
  }
  for (const text of dataNotes(bot, times)) add(6, 'backups', text);
  if (paused(bot)) add(7, 'more', 'it is in maintenance.', A.start);
  if (bot.status === 'stopped' && !bot.activeOp && !unknown(bot, now)) {
    out.push({ rank: 7, part: 'more', plain: true, ...(offersStop(bot) ? { text: 'It is stopped, but a part of it still runs.', buttons: [A.stop] } : { text: 'It is stopped.', buttons: [A.start, ...(offersDatabaseStop(bot, false) ? [A.stop] : [])] }) });
  }
  if (updateFailed(bot) && trouble?.kind !== 'update') add(8, 'updates', `last update: ${sentence(lastUpdateText(bot) ?? NO_REASON)}`, A.update);
  const updateText = (count?: number | null) => `an update waits${count ? `: ${plural(count, 'change')}` : ''}.`;
  if (bot.updateAvailable) out.push({ rank: 8, part: 'updates', text: updateText(bot.behindBy), room: updateText(999), buttons: [A.update] });
  const repos = bot.firstRepos ?? [];
  if (repos.length) add(9, 'modules', `${repos.length === 1 ? 'one module collection' : `${repos.length} module collections`} of the first form ${repos.length === 1 ? 'is' : 'are'} not in the bot yet: ${waitingRepoText(repos[0])}`);
  if (siteIsOff(bot)) add(10, 'web', 'its dev site is off.', A.site, A.hide);
  const next = siteMoves(bot);
  if (next) add(10, 'web', `dev site: its address changes to ${next} at the next Build.`);
  return out;
}

/** Which bot the program opens on: one whose work or move of its data failed and was not seen yet, else the one that needs something most, else the first. */
export function neediest(bots: Bot[], now: number, times: Times): Bot | undefined {
  const failed = bots.find((b) => [untold(b), untoldMove(b, times)].some((end) => end && end.outcome !== 'good'));
  if (failed) return failed;
  const rank = (b: Bot) => needsOf(b, now, times).find((n) => !n.plain)?.rank ?? Infinity;
  const first = Math.min(...bots.map(rank));
  return bots.find((b) => rank(b) === first);
}

export const needText = (n: Need) => (n.plain ? n.text : `Needs doing: ${n.text}`);

/** The right end of the title row. */
export function countsText(bots: Bot[], now: number): string {
  if (!bots.length) return 'no bot yet';
  const group = (b: Bot) => (b.activeOp ? 'being worked on' : unknown(b, now) ? "can't confirm" : b.status === 'error' ? 'failed' : b.status === 'running' || b.status === 'stopped' ? b.status : 'being worked on');
  const parts = ['running', 'stopped', 'failed', 'being worked on', "can't confirm"].map((word) => [bots.filter((b) => group(b) === word).length, word] as const);
  const updates = bots.filter((b) => b.updateAvailable).length;
  return `${plural(bots.length, 'bot')}: ${[...parts.filter(([n]) => n).map(([n, word]) => `${n} ${word}`), ...(updates ? [`${plural(updates, 'update')} waiting`] : [])].join(', ')}`;
}

// The rows of Settings and Backups

export interface Row {
  key: string;
  /** Why it cannot be changed. */
  closed?: string;
  /** A saved value stands behind it, which can be taken off. */
  saved?: boolean;
  /** It is one of the settings that most people leave alone, or their line. */
  inner?: boolean;
  kind: 'setting' | 'fold' | 'backup' | 'info';
  name: string;
  value: string;
  /** What stands under the list while the row is chosen. */
  about?: string;
  style?: Style;
}

const TOKEN = /^(DISCORD_|BOT_|CLIENT_)?TOKEN$/;
const SERVER: [string, string] = ['Server id', 'the Discord server the bot works in.'];
const APPLICATION: [string, string] = ['Application id', "the bot's number in the Discord developer portal."];
const NAMED: Record<string, [name: string, about: string] | undefined> = {
  GUILD_ID: SERVER, DISCORD_GUILD_ID: SERVER, CLIENT_ID: APPLICATION, DISCORD_CLIENT_ID: APPLICATION, APPLICATION_ID: APPLICATION, APP_ID: APPLICATION,
  DEVS: ['Admins', "the people who may change the bot from Discord. This is the bot's dev list. It is not the list of administrators of your Discord server."],
  DISCORD_CLIENT_SECRET: ['Discord client secret', 'people sign in to the dev site with it.'],
};

const isToken = (key: string, tokenVarName?: string) => key === tokenVarName || TOKEN.test(key);

/** What a setting is called on this screen, and what it is. */
export function named(v: EditorVar, tokenVarName?: string): [name: string, about: string] {
  if (isToken(v.key, tokenVarName)) return ['Discord token', 'the bot signs in to Discord with it.'];
  const name = v.label || v.displayLabel || v.key;
  return NAMED[v.key] ?? [name, v.description || `the bot reads it as ${v.key}.`];
}

/** Whether the bot does not describe this stored setting, so that a person added it. */
export const isAdded = (v: EditorVar, tokenVarName?: string) => !v.label && !v.displayLabel && !v.description && !isToken(v.key, tokenVarName);

/** Whether this is a setting that a person added and that the screen knows by its name alone. */
export const isOwn = (v: EditorVar, tokenVarName?: string) => isAdded(v, tokenVarName) && named(v, tokenVarName)[0] === v.key;

const PORTAL = "In the Discord developer portal, open the bot's application, then";
const FIND: Record<string, string | undefined> = {
  'Discord token': `${PORTAL} Bot. Discord shows a token only when it is made. If you did not keep yours, press Reset Token to get a new one.`,
  'Discord client secret': `${PORTAL} OAuth2. Copy the value of Client Secret.`,
  'Application id': `${PORTAL} General Information. Copy the value of Application ID.`,
  'Server id': 'Discord shows the ids of servers while its Developer Mode is on. That switch is in the settings of Discord, under Advanced.',
  Admins: 'Each person is one Discord user id. Discord shows the ids of users while its Developer Mode is on. That switch is in the settings of Discord, under Advanced.',
};
/** Where a person finds the value of a setting with this name; undefined for one that this program does not know. */
export const findText = (name: string) => FIND[name];

const SHORT: Record<string, string | undefined> = {
  'Discord token': "On the application's page Bot, under Token: Reset Token makes a new one.",
  'Discord client secret': "On the application's page OAuth2: the value of Client Secret.",
  'Application id': "On the application's page General Information: Application ID.",
  'Server id': 'Discord shows the ids of servers while its Developer Mode is on.',
  Admins: 'Discord user ids, with a comma between two.',
};
/** The same in one line, for a form that has said what "the application" is. */
export const shortFind = (name: string) => SHORT[name];

const EMPTY = 'not set, needed';

/** Whether another setting has the value that a rule asks for. */
export const holdsIn = (vars: EditorVar[]) => (when: EditorVar['showWhen']) => !when || matches(when.equals, (vars.find((v) => v.key === when.key)?.value ?? '').trim());

function settingValue(v: EditorVar, holds: ReturnType<typeof holdsIn>): Pick<Row, 'value' | 'style'> {
  const none = (v.requiredWhen ? holds(v.requiredWhen) : v.required) ? { value: EMPTY, style: 'warn' as const } : { value: 'not set' };
  if (v.inactive) return { value: 'not used on this machine', style: 'muted' };
  if (v.undecryptable) return { value: "can't be read any more", style: 'warn' };
  if (v.sensitive) return v.isSet ? { value: 'saved, hidden' } : none;
  const value = (v.value ?? '').trim();
  if (!value) return none;
  if (v.list) {
    const n = value.split(',').filter((s) => s.trim()).length;
    return { value: v.key === 'DEVS' ? (n === 1 ? '1 person' : `${n} people`) : n === 1 ? '1 entry' : `${n} entries` };
  }
  return { value: v.options?.find((o) => String(o.value) === value)?.label || value };
}

const fileName = (path: string) => path.split('/').pop() || path;

/** The settings files that the bot does not use now and whose stored text can't be read. */
const unusedLost = (config?: BotConfig) => (config?.files ?? []).filter((f) => f.bodyUndecryptable && (f.inactive || f.enabled === false)).map((f) => fileName(f.path));

function settingNotes(env: BotEnv, config?: BotConfig): string[] {
  const kept = (file: string, copies: string[] = []) => copies.length > 0 && `copies of damaged ${file} kept beside it: ${copies.join(', ')}.`;
  const problem = env.secretKeyProblem || config?.secretKeyProblem;
  return [
    problem && `secrets cannot be saved: ${problem}. Fix the key file and restart the manager.`,
    kept('storage.json', env.corruptCopies), kept('configFiles.json', config?.corruptCopies),
    ...(config?.files ?? []).map((f) => f.manifest && f.parsed === null && !f.bodyUndecryptable && f.body?.trim() && `${fileName(f.path)}: the file does not parse, so its guided form is paused.`),
  ].filter((text): text is string => !!text);
}

/** The keys of the needed settings that the manager names as missing, then of those whose value can't be read. */
export function lackingKeys(env: BotEnv): { missing: string[]; lost: string[] } {
  const lost = [...new Set([...(env.undecryptable ?? []), ...(env.vars ?? []).filter((v) => v.undecryptable).map((v) => v.key)])];
  return { missing: (env.missing ?? []).filter((key) => !lost.includes(key)), lost };
}

const lostFiles = (config?: BotConfig) => (config?.files ?? []).filter((f) => f.bodyUndecryptable && !f.inactive && f.enabled !== false);
export const hasLostFile = (config?: BotConfig) => lostFiles(config).length > 0;

/** What the manager itself names as missing or unreadable. It starts no bot with a stored value or a settings file in use that it can't read. */
export function lackingOf(env: BotEnv, config?: BotConfig): Lacking {
  const names = (keys: string[] = []) => keys.map((key) => named(env.vars?.find((v) => v.key === key) ?? { key }, env.tokenVarName)[0]);
  const { missing, lost } = lackingKeys(env);
  const files = lostFiles(config).map((f) => fileName(f.path));
  const notes = settingNotes(env, config);
  return { missing: names(missing), lost: [...names(lost), ...files], ...(notes.length ? { notes } : {}) };
}

/** The needed settings with no saved value that the manager does not name as missing: the bot's own files may give them one. */
function unsaved({ vars = [], missing = [], tokenVarName }: BotEnv): string[] {
  const holds = holdsIn(vars);
  return vars.filter((v) => holds(v.showWhen) && settingValue(v, holds).value === EMPTY && !missing.includes(v.key)).map((v) => named(v, tokenVarName)[0]);
}

/** The manager's newest answers about a bot. Without `env` or `config` that read gave no settings, or did not end in time. */
export interface Answers {
  bot: Bot;
  now: number;
  /** Whether the newest read of the list gave one. */
  listRead: boolean;
  needs: Need[];
  env: BotEnv | undefined;
  config: BotConfig | undefined;
  /** When these two came; an answer that is as old as a status check may be says nothing about now. */
  envAt: number | null | undefined;
  configAt: number | null | undefined;
  /** A person hid how the last work ended. */
  hidden?: boolean;
}

interface Fact {
  known: boolean;
  /** The reason that is shown while it is not known; without one, a need or another fact says it. */
  why?: string | false | null;
  /** The same as a question that the manager can't answer. */
  ask?: string | false;
  /** The reason is only that the manager works on the bot. */
  work?: boolean;
}

/** What the list sends for every bot, null or false when there is nothing. */
const SENT = ['activeOp', 'statusCheckedAt', 'updateAvailable', 'pendingApply', 'lane', 'cutOp', 'keptOp', 'migrate', 'maintenance', 'maintenanceDrift', 'fenceStuck', 'fleetBackup', 'lastWork', 'failedWork', 'backupRunning', 'chain'] as const satisfies ReadonlyArray<keyof Bot>;
const STATES = ['running', 'stopped', 'error'];
const PASSING = ['starting', 'stopping', 'building'];
const REPORTS: Record<string, string | undefined> = { held: '', starting: 'it is not online yet', waiting: 'it waits and is not online yet' };
const SITE_PLACES = ['served', 'no-web-pages', 'casaos'];
const STRANGE = 'the manager gave an answer about it that this program does not know';

/** Whether its last order was Running and every step of it is confirmed. */
const settledRun = (order: Bot['maintenance']) => !!order?.settled && order.state === 'running';

/** All that has to be known before a bot is said to need nothing. */
function factsOf({ bot, now, listRead, needs, env, config, envAt, configAt, hidden }: Answers): Fact[] {
  const { status, report, lane, maintenance: order, fleetDbReplicaSeed: seed, devSite: site } = bot;
  const busy = !!bot.activeOp;
  const old = unknown(bot, now);
  const fresh = !busy && !old;
  const runs = status === 'running' && !old;
  const passes = !old && PASSING.includes(status!);
  const moves = (!!seed && seed.parked !== true) || (!!bot.migrate && bot.migrate.phase !== 'waiting');
  const goesOn = !!lane && !lane.ended && !lane.interrupted;
  const work = bot.activeOp ? workNow(bot.activeOp) : moves ? workNow('migrate') : goesOn ? workNow(lane.op ?? '') : passes ? `${status} now` : null;
  const whole = !!env && !env.storeBroken;
  const empty = env ? unsaved(env) : [];
  const { missing, lost } = env ? lackingOf(env, config) : { missing: [], lost: [] };
  const dumps = recorded(bot);
  const copyGone = !!bot.fleetDbReplica?.copyCleared;
  const isNew = (at: number | null | undefined) => typeof at === 'number' && now - at <= STATUS_CHECK_STALE_MS;
  const tooOld = `last read more than ${STATUS_CHECK_STALE_MS / 1000} s ago`;
  const ran = settledRun(order);
  const warning = order?.settled ? order.lastError || order.hookError || order.noStart || (order.fleet?.verdict && order.fleet.verdict.kind !== 'confirmed' && order.fleet.verdict.text) || order.fleet?.orderError?.reason : null;
  const remade = [bot.fleetDb?.restartOwed, bot.fleetDbReplica?.restartOwed].filter(Boolean).join(' and ');
  const testing = dumps.find((f) => f.test?.result === 'running' || f.test?.result === 'interrupted')?.test;
  const unknownKept = (bot.fleetDbReplicaKept ?? []).filter((k) => k.held === 'unknown').map((k) => k.volume);
  const [unused] = unusedLost(config);
  const trouble = workTrouble(bot);
  const hasDatabase = !!(bot.fleetDb || bot.fleetDbReplica);
  const databaseIs = bot.databaseUp === false ? 'its database does not run' : bot.databaseUp === 'restarting' ? 'docker keeps restarting its database' : bot.databaseUp === 'paused' && 'its database is paused in docker';
  const hasPage = !!(bot.publicUrl || bot.webOpenUrl || bot.hostPort);
  return [
    { known: listRead, why: 'the list of your bots could not be read' },
    { known: !!env, why: 'its settings could not be read' },
    { known: isNew(envAt), why: env && `its settings were ${tooOld}` },
    { known: env?.storeBroken === false, why: env && (env.storeBroken ? 'the file with its settings is damaged, so values may be missing' : STRANGE) },
    { known: !!env?.tokenVarName, why: whole && "the manager doesn't know which settings it needs" },
    { known: [env?.vars, env?.missing, env?.undecryptable].every(Array.isArray), why: whole && STRANGE },
    { known: !empty.length, why: whole && `no value is saved for its ${empty[0]}${others(empty)}` },
    { known: !missing.length && !lost.length && env?.valid !== false, why: !missing.length && !lost.length && env?.valid === false && !env.storeBroken && STRANGE },
    { known: config?.storeBroken === false && Array.isArray(config.files), why: env && (!config || config.storeBroken ? 'its settings files could not be read' : STRANGE) },
    { known: isNew(configAt), why: env && config && `its settings files were ${tooOld}` },
    { known: !unused, why: `${unused}, a settings file that is not in use, can't be read any more` },
    { known: work === null, why: `the work on it has not ended (${work})`, work: busy || moves },
    { known: !lane, why: !busy && !goesOn && !failedWork(bot, now) && `the manager still keeps a record of its last ${lane?.op ?? 'work'}` },
    { known: (!bot.cutOp || cutIsTold(bot)) && !bot.keptOp },
    { known: !waitsForOnline(bot), why: 'it has not said since its last work that it is online', work: true },
    { known: !bot.backupRunning, why: 'a backup of it is being made', work: true },
    { known: !bot.chain, why: !busy && 'a work of several steps on it has not ended', work: true },
    { known: !trouble, why: trouble && hidden && troubleText(trouble) },
    { known: !bot.lastUpdate?.unsure || (runs && report?.state === 'online'), why: "the manager can't confirm that the version of its last update stays up" },
    { known: !runs || !hasDatabase || bot.databaseUp === true, why: databaseIs, ask: !databaseIs && 'its database runs' },
    { known: SENT.every((field) => bot[field] !== undefined), why: STRANGE },
    { known: runs, ask: !busy && old && 'it runs', why: fresh && !passes && !STATES.includes(status!) && `its state is "${status}", which this program does not know` },
    { known: runs && report?.state === 'online', ask: !busy && runs && !report?.state && 'it is online', why: !busy && runs && !!report?.state && (REPORTS[report.state] ?? STRANGE) },
    { known: !order || (!!order.settled && order.state === 'running'), why: fresh && !!order?.settled && !paused(bot) && status !== 'stopped' && STRANGE },
    { known: !ran || (order?.hook !== 'unconfirmed' && order?.login !== 'unconfirmed' && order?.login !== 'blocked' && order?.savedByBot !== 'maintenance'), why: "the manager can't confirm that it left maintenance" },
    { known: !warning, why: `the last change of its state ended with a warning (${given(warning || '')})` },
    { known: !order?.noAdmin, why: "its database has no dbm_admin role, so the manager can't block the bot's login in it" },
    { known: !bot.laneStoppedAt, why: 'a hand-over, a move by file or Receive stopped it, and the manager still keeps a record of that' },
    { known: bot.updateAvailable === false && !bot.updateCantConfirm && bot.sourceType !== 'docker-image' && !!bot.lastBuiltCommit, ask: !neverBuilt(bot) && !(bot.updateAvailable && bot.lastBuiltCommit) && 'an update waits' },
    { known: !dumps.some((f) => f.listError), ask: 'its backups work' },
    { known: !dumps.some((f) => f.lastError), why: !dumps.some((f) => f.alerts?.dumps) && 'its last backup failed' },
    { known: !dumps.some((f) => f.down), why: !dumps.some((f) => f.alerts?.down) && 'its database does not run' },
    { known: !dumps.some((f) => f.test?.result === 'failed'), why: !dumps.some((f) => f.alerts?.test) && 'its newest backup was tried out and does not work' },
    { known: !testing, why: `the test of its newest backup ${testing?.result === 'running' ? 'has not ended' : 'was cut short by a restart of the manager'}` },
    { known: !dumps.some((f) => f.enabled && f.lastFile === null && !f.paused && !f.skip && !f.lastError && !f.listError), why: 'it has no backup yet' },
    { known: !dumps.some((f) => f.skip === 'seed'), why: !seed && 'the backups of its copy wait for the end of a seed' },
    { known: !alertsOf(bot).some((a) => a.dm === 'pending'), why: 'a message to the owner is being sent' },
    { known: !remade, why: `its next start makes its database container again (${remade})` },
    { known: !unknownKept.length, why: `the manager can't confirm what the volume ${unknownKept[0]} held when Remove replica left it` },
    { known: !bot.projectVolumesUnverified, why: 'the manager could not read a compose file of it, so its record of the volumes of this bot may lack some' },
    { known: bot.dataPlace !== null, why: "the manager can't confirm where it keeps its data" },
    { known: !bot.skipCommit, why: !updateFailed(bot) && `the update to ${bot.skipCommit?.slice(0, 7)} did not end well, and the automatic update skips it` },
    { known: !bot.ownerMessage || bot.ownerMessage.sent === true, why: "the manager can't confirm that the owner was told how its last update ended" },
    { known: !(runs && hasPage && bot.webUiReady === false), why: !busy && 'its web pages have not reported reachable yet' },
    { known: !copyGone, why: !seed && !bot.fleetCopyAlerts?.held && !bot.fleetCopyAlerts?.stopped && 'the copy of its database on this machine was deleted and is not made again yet' },
    { known: !site || bot.devSiteChoice === 'none' || (!site.unread && SITE_PLACES.includes(site.place!)), ask: 'its dev site is on' },
    { known: !needs.length },
  ];
}

/**
 * Says that nothing needs doing when every fact is known, else why that can't be confirmed, with at most `most` reasons.
 * Null when the needs are all there is to say.
 */
export function nothingNeedsDoing(answers: Answers, most = Infinity): Said | null {
  const open = factsOf(answers).filter((f) => !f.known);
  if (!open.length) return good('Nothing needs doing.');
  const more = answers.needs.length > 0;
  const facts = [...new Set(open.map((f) => f.why).filter((why): why is string => !!why))];
  const asked = open.map((f) => f.ask).filter((ask): ask is string => !!ask);
  if (!facts.length && !asked.length) {
    if (more) return null;
    facts.push(STRANGE);
  }
  const onlyWork = open.every((f) => f.work || !(f.why || f.ask)) && open.some((f) => f.work);
  const why = facts.slice(0, most);
  const shown = asked.slice(0, Math.max(0, most - facts.length));
  if (shown.length) why.push(`the manager can't say whether ${[shown.slice(0, -1).join(', whether '), ...shown.slice(-1)].filter(Boolean).join(' or whether ')}`);
  const left = facts.length + asked.length - Math.min(most, facts.length + asked.length);
  if (left) why.push(`${plural(left, 'more reason')} (V)`);
  const all = [why.slice(0, -1).join(', '), ...why.slice(-1)].filter(Boolean).join(', and ');
  return { text: `Can't confirm that nothing ${more ? 'else ' : ''}needs doing: ${all}.`, style: onlyWork ? 'accent' : 'warn' };
}

const FILLED = 'The manager fills this in itself.';

/**
 * `config` is the answer about the settings files, the reason why there is none, or null while it is read. `changed` holds the plain values that
 * were changed and are not saved: which settings are shown goes by them.
 */
export function settingRows(env: BotEnv, config: BotConfig | string | null, wide: boolean, open: boolean, changed: Record<string, string> = {}): Row[] {
  const vars = env.vars ?? [];
  const holds = holdsIn(vars.map((v) => (v.key in changed ? { ...v, value: changed[v.key] } : v)));
  const row = (v: EditorVar, inner = ''): Row => {
    const [name, about] = named(v, env.tokenVarName);
    const closed = v.inactive ? sentence(v.inactive) : v.autoWired ? FILLED : undefined;
    return { key: v.key, kind: 'setting', name: inner + name, ...settingValue(v, holds), about: `${name}: ${closed ?? about}`, ...(closed ? { closed } : {}), saved: !!v.isSet, inner: inner !== '' };
  };
  const shown = vars.filter((v) => holds(v.showWhen));
  const more = shown.filter((v) => v.advanced);
  const out: Row[] = [];
  if (env.storeBroken) out.push({ key: 'broken', kind: 'info', name: 'The file with these settings is damaged: values may be missing.', value: '', style: 'warn' });
  out.push(...shown.filter((v) => !v.advanced).map((v) => row(v)));
  if (typeof config === 'string') out.push({ key: 'files', kind: 'info', name: "Can't read its settings files.", value: '', about: sentence(config), style: 'warn' });
  else {
    for (const f of config?.files ?? []) {
      const name = fileName(f.path);
      const lines = (f.body ?? '').replace(/\n$/, '').split('\n').length;
      const value = f.bodyUndecryptable ? "a settings file that can't be read any more" : f.inactive ? 'a settings file, not used here' : f.enabled === false ? 'a settings file, turned off' : `a settings file${wide ? `, ${plural(lines, 'line')}` : ''}`;
      out.push({ key: `file ${f.path}`, kind: 'setting', name, value, about: `${name}: ${f.inactive ? sentence(f.inactive) : `the bot reads it at ${f.path}.`}`, ...(f.inactive ? { closed: sentence(f.inactive) } : {}), ...(f.bodyUndecryptable ? { style: 'warn' } : {}) });
    }
  }
  if (more.length) out.push({ key: 'more', kind: 'fold', name: `${open ? '-' : '+'} More settings`, value: `${more.length} of them`, about: 'More settings: what most people leave alone.', inner: true });
  if (open) out.push(...more.map((v) => row(v, '  ')));
  return out;
}

const REASON: Record<string, string | undefined> = { hourly: 'every hour', daily: 'every night', safety: 'before a change of its data' };
const TRIED: Record<string, string | undefined> = { passed: ', tried out: it works', failed: ', tried out: it does not work' };

function scheduleText(main: BackupFamilyStatus): string {
  if (!main.enabled) return 'never: backups are off for this bot';
  const at = `every hour, and every night at ${String(main.hour ?? 0).padStart(2, '0')}:00`;
  if (main.paused) return `none while its database is stopped; then ${at}`;
  return main.skip ? `none for now; then ${at}` : at;
}

interface Dated { day: string; night: boolean; row: Row }

/** One backup for each day, the newest one of the first day and the nightly one of the others, and a row that opens the rest. */
function byDay(all: Dated[], opened: Set<string>): Row[] {
  return [...new Set(all.map((r) => r.day))].flatMap((day, i) => {
    const same = all.filter((r) => r.day === day);
    const first = (i ? same.find((r) => r.night) : undefined) ?? same[0];
    const rest = same.filter((r) => r !== first).map(({ row }) => ({ ...row, name: `  ${row.name}` }));
    if (!rest.length) return [first.row];
    const key = `day ${day}`;
    const fold: Row = { key, kind: 'fold', name: `${opened.has(key) ? '-' : '+'} ${rest.length} more of ${day}`, value: '' };
    return [first.row, fold, ...(opened.has(key) ? rest : [])];
  });
}

/** The backups that this manager makes of the bot's database. */
export function dumpRows(bot: Bot, backups: BackupEntry[], times: Times, opened: Set<string>): Row[] {
  const main = bot.fleetBackup?.main ?? bot.fleetBackup?.copy;
  const tests = families(bot).map((f) => f.test);
  const all = backups.map((b): Dated => {
    const at = times.minute(b.takenAt ?? b.mtime);
    const tried = TRIED[tests.find((t) => t?.file === b.file)?.result ?? ''] ?? '';
    const value = `${formatBackupSize(b.size)}, ${REASON[b.kind ?? ''] ?? 'made for another reason'}${b.family === 'copy' ? ', of the copy' : ''}${tried}`;
    return { day: at.slice(0, 10), night: b.kind === 'daily', row: { key: b.file, kind: 'backup', name: at, value } };
  });
  const rows = all.length ? byDay(all, opened) : [{ key: 'none', kind: 'info', name: 'No backup yet.', value: '', style: 'muted' } satisfies Row];
  return main ? [{ key: 'schedule', kind: 'setting', name: 'When backups are made', value: scheduleText(main) }, ...rows] : rows;
}

/** The backups that a bot with its data in files makes itself. */
export function ownBackupRows({ snapshots }: BotBackups, times: Times, opened: Set<string>): Row[] {
  if (!snapshots.length) return [{ key: 'none', kind: 'info', name: 'The bot has made no backup yet.', value: '', style: 'muted' }];
  return byDay(snapshots.map((s): Dated => {
    const name = s.takenAt === null ? s.name : times.minute(s.takenAt);
    const value = s.state === 'damaged' ? `damaged${s.cause ? `: ${s.cause}` : ''}` : `${s.bytes === null ? 'size unknown' : formatBackupSize(s.bytes)}, made by the bot${TRIED[s.test ?? ''] ?? ''}`;
    return { day: s.takenAt === null ? 'an unknown day' : name.slice(0, 10), night: false, row: { key: s.name, kind: 'backup', name, value, ...(s.state === 'damaged' ? { style: 'warn' } : {}) } };
  }), opened);
}

/** What stands under the backups: earlier data, and where the data is. */
export function dataRows(bot: Bot): Row[] {
  const place = bot.fleetDb ? 'in a database on this machine' : bot.fleetDbReplica ? 'on another machine; this one holds a copy' : bot.dataPlace === 'json' ? 'in files on this machine'
    : bot.dataPlace === 'outside' ? 'in a database that this manager does not run' : bot.dataPlace === null ? "can't confirm: its settings could not be read" : '';
  return [
    ...(bot.keptSets ?? []).map((set): Row => ({ key: `kept ${set.id}`, kind: 'info', name: 'Earlier data', value: `of ${keptSetDate(set.id)}, not in use` })),
    ...(place ? [{ key: 'place', kind: 'info', name: 'Where the data is', value: place } satisfies Row] : []),
  ];
}

/** Why no list of backups can be read for this bot; null when one can. */
export function noBackupsText(bot: Bot): string | null {
  if (layoutOf(bot) !== 'none') return null;
  if (bot.dataPlace !== 'json' || !bot.botSettings) return 'The manager makes no backups of this bot.';
  return bot.status === 'running' ? null : 'Its own backups can be read only while it runs.';
}
