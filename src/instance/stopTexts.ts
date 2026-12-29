/** What a stop says of the bot's own database, and the way to stop both that other texts send a person to. */

/** The tick of the Stop question. */
export const STOP_DATABASE_TICK = 'Also stop its database';

/**
 * `where`: empty, " there", or " on" with the machine's name. `receiving`: that database may wait to receive a main,
 * which refuses every stop of it.
 */
export const stopBoth = (where: string, receiving = false): string => `${receiving ? `press Stop receiving${where} if the Database screen shows it, then ` : ''}stop the bot${where} with "${STOP_DATABASE_TICK}" ticked (if it is stopped already, stop its database${where})`;

export interface DatabaseEnd { success: boolean; error?: string; warning?: string; unsure?: true; text?: string }

/**
 * The end of a stop whose app is gone. `kept`: the database was to stay. `copy`: it is a live copy. `up`: whether docker
 * runs it now, null when docker did not answer.
 */
export function databaseEnd(name: string, { kept, copy, container, up }: { kept: boolean; copy: boolean; container: string; up: boolean | null }): DatabaseEnd {
  const its = copy ? 'its copy of the database' : 'its database';
  const Its = copy ? 'Its copy of the database' : 'Its database';
  const text = `${name} was stopped.`;
  if (kept) {
    if (up) return { success: true, text: `${text} ${Its} keeps running.` };
    return { success: true, text, warning: up === null ? `Can't confirm whether ${its} runs: docker did not answer` : `${Its} is not running, so nothing is backed up until the bot is started` };
  }
  if (up) return { success: false, error: `the bot is stopped, but the container ${container} of ${its} still runs`, text: `${name} could not be stopped with ${its}: its container ${container} still runs.` };
  if (up === null) return { success: true, unsure: true, text, warning: `Can't confirm that ${its} is stopped: docker did not answer` };
  return { success: true, text: `${name} and ${its} were stopped.` };
}

/** One recorded database container and whether docker runs it, null when docker did not answer. */
export interface DatabaseRead { container: string; up: boolean | null }

/**
 * The end of a stop of the database of a bot that does not run. `which`: 'both' is a main beside a live copy. `before`:
 * the reads are those from before the stop, and none of them found one that runs. `refused`: there was nothing to stop.
 */
export function databaseStopEnd(name: string, which: 'main' | 'copy' | 'both', reads: DatabaseRead[], before: boolean): DatabaseEnd & { refused?: 'stopped' } {
  const both = which === 'both';
  const the = which === 'copy' ? `the copy of the database of ${name}` : `the database of ${name}${both ? ' and its copy of another database' : ''}`;
  const its = which === 'copy' ? 'its copy of the database' : `its database${both ? ' and its copy of another database' : ''}`;
  const opening = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  const up = reads.filter(r => r.up).map(r => r.container);
  const unread = reads.some(r => r.up === null);
  if (up.length > 0) {
    const why = `${both ? 'could not both' : 'could not'} be stopped: ${both ? '' : 'its container '}${up.join(' and ')} still run${up.length === 1 ? 's' : ''}`;
    return { success: false, error: `${opening(its)} ${why}`, text: `${opening(the)} ${why}.` };
  }
  if (before && unread) {
    const [asked, told] = both ? ['its databases run', 'they run'] : [`${its} runs`, 'it runs'];
    return { success: false, error: `Docker did not say whether ${asked}, so nothing was stopped`, text: `${opening(the)} could not be stopped: docker did not say whether ${told}, so nothing was stopped.` };
  }
  if (before) return { success: false, refused: 'stopped', error: `The bot and ${both ? 'its databases' : its} are stopped already` };
  if (unread) {
    const why = `${both ? 'are' : 'is'} stopped: docker did not answer`;
    return { success: false, unsure: true, error: `Can't confirm that ${its} ${why}`, text: `Can't confirm that ${the} ${why}.` };
  }
  return { success: true, text: `${opening(the)} ${both ? 'are' : 'was'} stopped.` };
}
