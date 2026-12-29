/** What a stop says of the bot's own database, and the way to stop both that other texts send a person to. */

/** The tick of the Stop question. */
export const STOP_DATABASE_TICK = 'Also stop its database';

/** `where`: "there", or "on" with the machine's name. */
export const stopBothText = (where: string): string => `stop the bot ${where} with "${STOP_DATABASE_TICK}" ticked (if it is stopped already, start it there first)`;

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
