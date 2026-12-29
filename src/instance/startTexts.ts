/** What a Start or a Restart says of its end when it ordered Running first, or when docker shows that nothing was replaced. */

/** `stays`: `warning` holds the bot's reason why it stays in maintenance; `besides` is the warning without it. */
export interface StartEnd { success: boolean; error?: string; warning?: string; unsure?: true; text?: string; stays?: { besides?: string } }

const joined = (warnings: Array<string | undefined>): { warning?: string } => {
  const warning = warnings.filter(Boolean).join('; ');
  return warning ? { warning } : {};
};

/**
 * The end of an order that settled. `ran`: the app ran before it, so nothing was started. `runs`: what docker says of the app
 * after it, null when it did not answer. `took`: the bot itself took the order. `stays`: why the bot stays in maintenance all
 * the same. `waits`: a change waits to be applied.
 */
export function orderSettledEnd(name: string, { ran, runs, took, stays, waits, warning }: { ran: boolean; runs: boolean | null; took: boolean; stays?: string; waits: boolean; warning?: string }): StartEnd {
  const staying = (besides: Array<string | undefined>): Pick<StartEnd, 'stays'> => (stays ? { stays: { besides: joined(besides).warning } } : {});
  if (!ran) return { success: true, ...joined([warning, stays]), ...staying([warning]) };
  if (runs === false) return { success: false, error: 'the bot ran when the start began, and it does not run now; start it again', text: `${name} ran when the start began, and it does not run now. Start it again.`, ...joined([warning]) };
  if (runs === null) return { success: false, unsure: true, error: "docker did not answer, so the manager can't confirm that the bot runs", text: `Can't confirm whether ${name} runs: docker did not answer.`, ...joined([warning]) };
  const change = waits ? 'a change still waits to be applied' : undefined;
  const warnings = joined([warning, stays, change]);
  if (stays) return { success: true, unsure: true, text: `${name} took the order to leave maintenance.`, ...warnings, ...staying([warning, change]) };
  return { success: true, text: took ? `${name} left maintenance.` : `${name} runs normally.`, ...warnings };
}

/** The end of an order that did not settle. `error`: the order's own text. `runs`: what docker says of the app now, null when it did not answer. */
export function orderUnsettledEnd(kind: 'start' | 'restart', name: string, { error, why, runs }: { error: string; why: string; runs: boolean | null }): StartEnd {
  const reason = why.replace(/\.$/, '');
  if (runs === false) return { success: false, error, text: `${name} could not be ${kind}ed: ${reason}.` };
  const text = runs ? `${name} runs, but can't confirm that it runs normally: ${reason}.` : `Can't confirm whether ${name} runs: docker did not answer. ${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`;
  return { success: false, unsure: true, error, text };
}

/** The end of a restart after which docker shows the container from before its stop. */
export const notReplacedEnd = (name: string): StartEnd => ({
  success: false, unsure: true, error: "docker still shows the container from before, so the manager can't confirm the restart",
  text: `Can't confirm that ${name} was restarted: docker still shows the container from before.`,
});
