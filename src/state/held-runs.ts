// Whether a bot's finished runs are all held here (left-out-runs.ts). Apart, with no imports: what only counts loads
// neither the server's address nor the translations.

type Counted = { tasks?: ReadonlyArray<{ routineRunId?: string }>; threadCounts?: { runs: number } };

/** The server left finished runs out of this bot's list. */
export const leavesRunsOut = (bot: { threadCounts?: { runs: number } } | undefined): boolean => (bot?.threadCounts?.runs ?? 0) > 0;

/** How many runs were not held once a list had arrived, by that list's counts. A run that starts later is held, and
 * must not stand in for one that is missing. */
const unheld = new WeakMap<object, number>();
const unheldNow = ({ tasks = [], threadCounts }: Counted) => (threadCounts?.runs ?? 0) - tasks.filter((task) => task.routineRunId).length;

/** Whether the bot has finished runs that are not held here. */
export const lacksRuns = (bot: Counted): boolean => leavesRunsOut(bot) && (unheld.get(bot.threadCounts!) ?? unheldNow(bot)) > 0;

/** Settles the number for a list that has just arrived. */
export function listArrived(bot: Counted): void {
  if (bot.threadCounts && !unheld.has(bot.threadCounts)) unheld.set(bot.threadCounts, unheldNow(bot));
}

/** The bot was read whole: every run these counts stand for is held. */
export function everyRunHeld(threadCounts: object): void { unheld.set(threadCounts, 0); }
