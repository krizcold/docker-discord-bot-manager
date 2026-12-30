import { Bot, PortBind } from './api';
import { utcText } from '../../instance/backupFiles';
import { NO_WEB_PAGES } from '../../instance/devSite';
import { sourceName, WEB_STARTING } from './dbtext';

/** Data column: only what the list route says; "-" when it says nothing, and null from the route means its env store read failed. */
export function dataText(bot: Bot, detail = false): string {
  if (bot.fleetDb || bot.fleetDbReplica) return 'Postgres';
  if (bot.dataPlace === 'json') return 'files';
  if (bot.dataPlace === 'outside') return 'outside';
  if ('dataPlace' in bot && bot.dataPlace === null) return detail ? "can't confirm: the bot's settings could not be read" : "can't confirm";
  return '-';
}

/** Copy column: the copy role the list route reports; it reports no sync state, so none is shown. */
export function copyText(bot: Bot): string {
  if (bot.fleetDbReplicaSeed) return bot.fleetDbReplicaSeed.phase ? `seed ${bot.fleetDbReplicaSeed.phase}` : 'seed';
  if (bot.fleetDbReplica?.copyCleared) return 'cleared';
  if (bot.fleetDbReplica) return 'copy here';
  if (bot.fleetDb?.replication) return 'main';
  return '-';
}

export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

export function lastBackupText(bot: Bot, now: number, detail = false): string {
  const listError = bot.fleetBackup?.main?.listError || bot.fleetBackup?.copy?.listError;
  if (listError) return detail ? `can't confirm: ${listError}` : "can't confirm";
  const stamps = [bot.fleetBackup?.main?.lastAt, bot.fleetBackup?.copy?.lastAt].filter((s): s is number => typeof s === 'number');
  return stamps.length ? ago(Math.max(...stamps), now) : '-';
}

// Three idle reconcile intervals: older than this, the status is not current.
export const STATUS_CHECK_STALE_MS = 90_000;

export function statusCheckedText(bot: Bot, now: number): string {
  if (!bot.statusCheckedAt) return 'status unknown: waiting for the next check';
  const at = Date.parse(bot.statusCheckedAt);
  const up = bot.servicesUp && bot.servicesUp.length ? ` (up: ${bot.servicesUp.join(', ')})` : '';
  return `${now - at > STATUS_CHECK_STALE_MS ? 'status unknown: ' : ''}last checked ${clock(at)}${up}`;
}

export function statusText(bot: Bot): string {
  const status = bot.status || '-';
  return bot.activeOp ? `${status} (${bot.activeOp})` : status;
}

// Control and format characters, lone surrogates and line separators would move the cursor or break the frame.
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}\s]+/gu;
// The frame counts one column per character; a terminal shows some characters past the Latin letters in two.
const NOT_ASCII = /[^ -~\u00a1-\u024f]/gu;

/** The text on one line of characters the frame can count, cut to `max` of them. */
function plainCut(text: string, max: number): string {
  const whole = [...text.replace(UNPRINTABLE, ' ').replace(NOT_ASCII, '?').trim()];
  return whole.length <= max ? whole.join('') : max > 0 ? `${whole.slice(0, max).join('').trimEnd()}...` : '';
}

/** What the bot last said about itself, its detail cut to `max` characters; null for a bot with no report or a stopped one. */
export function reportText(bot: Bot, max = Infinity): string | null {
  const report = bot.report;
  if (!report || bot.status === 'stopped') return null;
  if (!report.state) return `can't confirm: its last report was at ${clock(report.at)}`;
  const detail = plainCut(report.detail ?? '', max);
  if (report.state === 'held') {
    const reason = detail ? `: ${detail}` : '';
    return `held off${reason}${/[.!?]$/.test(reason) ? '' : '.'} Fix the cause, then press R Restart.`;
  }
  if (!detail) return report.state;
  return `${report.state}${report.state === 'online' ? '.' : ':'} ${detail}`;
}

/** How the last Update ended and when, cut to `max` characters; null for a bot with no update yet. */
export function lastUpdateText(bot: Bot, max = Infinity): string | null {
  const last = bot.lastUpdate;
  if (!last?.text) return null;
  const at = Date.parse(last.finishedAt ?? '');
  const when = Number.isFinite(at) ? utcText(at) : 'at an unknown time';
  return plainCut(last.text.includes(when) ? last.text : `${when}: ${last.text}`, max);
}

export function updateText(bot: Bot): string {
  if (bot.updateCantConfirm) return `can't confirm: ${bot.updateCantConfirm}`;
  if (bot.sourceType === 'docker-image') return '-';
  if (bot.updateAvailable) return bot.behindBy ? `available, ${bot.behindBy} commits behind` : 'available';
  return 'none';
}

const short = (commit: string) => commit.substring(0, 7);

/** The bot's source tag and commit line: built commit, the source's commit, its name or image. */
export function versionText(bot: Bot): string {
  if (bot.sourceType === 'docker-image') return `Image ${bot.imageRef || '-'}`;
  const from = bot.source ? `source ${sourceName(bot.source)}` : 'its source is not in the source list';
  const built = bot.lastBuiltCommit ? `Built ${short(bot.lastBuiltCommit)}` : 'Not built yet';
  const at = bot.source && bot.sourceHead ? ` at ${short(bot.sourceHead)}` : '';
  return `${built}; ${from}${at}`;
}

/** The bot's web address while it runs. */
export function webPageText(bot: Bot): string {
  if (bot.status !== 'running' || !(bot.publicUrl || bot.webOpenUrl || bot.hostPort)) return '-';
  if (!bot.webUiReady) return WEB_STARTING;
  const path = bot.webUiPath || '/';
  if (bot.publicUrl) return bot.publicUrl + path;
  if (bot.webOpenUrl) return bot.webOpenUrl;
  return `port ${bot.hostPort} on this machine, path ${path}`;
}

/** The dev site's address, or why it is off and what to do; null for an app that declares no such site. */
export function devSiteText(bot: Bot): string | null {
  const site = bot.devSite;
  if (!site) return null;
  if (site.place === 'casaos') return 'off: the manager serves no dev site on CasaOS.';
  if (site.place === 'no-web-pages') return `off: ${NO_WEB_PAGES}`;
  if (site.unread || !site.place) return `can't confirm: ${site.unread ?? 'the manager could not tell how this server runs its bots'}.`;
  const waits = bot.status === 'running' && bot.pendingApply === true;
  // The record follows the compose file, and a container that is still up may be older than that file.
  const maybeOn = bot.pendingApply === true && bot.status !== 'stopped' && bot.status !== 'error';
  const until = 'a build or a saved value waits for Apply or Restart, and until then the bot may still have the site';
  if (bot.devSiteChoice) {
    const off = 'it was turned off for this bot.';
    if (site.url && bot.status !== 'stopped' && bot.status !== 'error') return `off after the next Apply or Restart: ${off}`;
    return maybeOn ? `can't confirm that it is off: ${until}. I${off.slice(1)}` : `off: ${off}`;
  }
  if (site.missing.length > 0) {
    const one = site.missing.length === 1;
    const why = `${one ? site.missing[0] : `${site.missing.slice(0, -1).join(', ')} and ${site.missing[site.missing.length - 1]}`} ${one ? 'is' : 'are'} not set`;
    if (waits && site.url) return `off after the next Apply or Restart: ${why}. Until then the running bot keeps the values it started with.`;
    const turnOn = `Stop the bot, enter ${one ? 'it' : 'them'} with E Env, then press B Build.`;
    if (maybeOn) return `can't confirm that it is off: ${until}. ${why[0].toUpperCase()}${why.slice(1)}. ${turnOn}`;
    return `off: ${why}. ${turnOn}`;
  }
  if (maybeOn && !site.url) return `can't confirm that it is off: ${until}. Its address is written by a Build. Press B Build.`;
  if (!site.url) return 'off: its address is written by a Build. Press B Build.';
  if (site.url !== site.next) return `its address changes to ${site.next} at the next Build. Press B Build.`;
  if (waits) return `${site.url} (a build or a saved value waits for Apply or Restart)`;
  return bot.status === 'running' ? site.url : `${site.url} (the bot is not running)`;
}

/** Which address the bot's web UI port is published on; null when there is nothing to say. */
export function webPortText(bot: Bot, portBind: PortBind | null): string | null {
  const page = webPageText(bot);
  if (page === '-' || page === WEB_STARTING || (!bot.publicUrl && bot.webOpenUrl)) return null;
  const kept = 'a bot deployed under another bind keeps it until it is rebuilt';
  const exposed = portBind && !portBind.loopback && bot.hostPort
    ? `Bots deployed while BOT_PORT_BIND is ${portBind.bind} publish their web UI port (this bot's port is ${bot.hostPort}) on ${portBind.bind}`
    : '';
  if (bot.publicUrl) return exposed ? `${exposed}, where the Authelia login does not cover it; ${kept}.` : null;
  if (exposed) return `${exposed}, where other machines that reach that address can open it; ${kept}. Set BOT_DOMAIN_BASE to give bots public HTTPS URLs.`;
  if (portBind) return `Bots deployed while BOT_PORT_BIND is ${portBind.bind} publish their web UI port only on the server itself; ${kept}. Set BOT_DOMAIN_BASE to give bots public HTTPS URLs.`;
  return "can't confirm which address the web UI port is published on: the manager did not report BOT_PORT_BIND. Set BOT_DOMAIN_BASE to give bots public HTTPS URLs.";
}

// Each width is the longest text the column shows plus one space: Status "replica-remove" (the longest op name),
// Data and Last backup "can't confirm", Copy "seed preparing" (a longer seed phase is cut). Bots takes the rest.
const FIXED: Array<[string, number]> = [['Status', 15], ['Data', 14], ['Copy', 15], ['Last backup', 14]];
const BOTS_MIN = 12;

function cell(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width - 1) + ' ' : text.padEnd(width);
}

/** The columns that fit: Copy goes first when Bots would fall under its floor; below that the line is cut at the edge. */
function layout(inner: number): Array<{ name: string; width: number }> {
  const shown = FIXED.filter(([name]) => name !== 'Copy' || inner - 2 - FIXED.reduce((sum, [, w]) => sum + w, 0) >= BOTS_MIN);
  const fixed = shown.reduce((sum, [, w]) => sum + w, 0);
  return [{ name: 'Bots', width: Math.max(BOTS_MIN, inner - 2 - fixed) }, ...shown.map(([name, width]) => ({ name, width }))];
}

function line(prefix: string, texts: Record<string, string>, inner: number): string {
  return (prefix + layout(inner).map((c) => cell(texts[c.name], c.width)).join('').trimEnd()).slice(0, inner);
}

/** The list's Status cell: the running operation when there is one (the bot screen shows both), else what keeps a running bot from its work. */
export function listStatusText(bot: Bot): string {
  if (bot.activeOp) return bot.activeOp;
  if (bot.status === 'running' && bot.report?.state === 'waiting') return 'waiting';
  if (bot.status === 'running' && bot.report?.state === 'held') return 'held off';
  return bot.status || '-';
}

export function listHeader(inner: number): string {
  return line('  ', { Bots: 'Bots', Status: 'Status', Data: 'Data', Copy: 'Copy', 'Last backup': 'Last backup' }, inner);
}

export function listRow(bot: Bot, selected: boolean, now: number, inner: number): string {
  const texts = {
    Bots: bot.displayName || bot.id, Status: listStatusText(bot), Data: dataText(bot), Copy: copyText(bot), 'Last backup': lastBackupText(bot, now),
  };
  return line(selected ? '> ' : '  ', texts, inner);
}

export function clock(at: number): string {
  return new Date(at).toTimeString().slice(0, 8);
}
