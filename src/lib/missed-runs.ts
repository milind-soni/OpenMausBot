import { track } from "@/lib/analytics";
import type { Routine, RoutineComputer, RoutineRun } from "@/lib/routines";

/** The Automations page's line about scheduled runs this computer missed while it was off (MissedRunsLine): its Not now
 * keeps it away for good, as a notice dismissed. */
export const MISSED_RUNS_NOTICE = "missed-runs-cloud";
/** Where its Add a Cloud starts a checkout, on the Cloud's funnel. */
export const MISSED_RUNS_SOURCE = "app_missed_runs";
/** Only runs missed this recently count. */
export const MISSED_RUNS_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** Only a row closed after the computer was down at least this long counts: a short sleep is not worth a Cloud. */
export const MISSED_RUNS_MIN_DOWN_MS = 60 * 60_000;
/** The server's reason on a row it closed because this computer was asleep or the app was not running
 * (server/routine-catch-up.ts). */
const COMPUTER_OFF = "routines.server.part.computerOff";
/** A routine kept on one of these, or a bot that works on one, needs this computer: a Cloud cannot run it. */
const THIS_COMPUTER: ReadonlySet<string> = new Set<RoutineComputer>(["local", "vm"]);

type RunFacts = Pick<RoutineRun, "routineId" | "botId" | "status" | "scheduledFor" | "finishedAt" | "errorParams" | "skipped" | "computer" | "target" | "runOn">;
type RoutineFacts = Pick<Routine, "id" | "computer" | "target" | "runOn">;
type BotFacts = { id: string; computer?: string };

/** A routine's own computer, only where the server keeps one (server/routine-computer.ts routineComputer). */
function keptComputer(item: { computer?: RoutineComputer; target?: string; runOn?: string }): RoutineComputer | undefined {
  return item.target === "bot" && item.runOn !== "cloud" ? item.computer : undefined;
}

/** Its routine keeps this computer or the Local VM, or else its bot works on one of them: moving it to a Cloud would not
 * help. A bot on Auto, or a prompt that names a file here, cannot be told from here, so those count. */
export function needsThisComputer(run: Pick<RunFacts, "routineId" | "botId" | "computer" | "target" | "runOn">, routines: readonly RoutineFacts[], bots: readonly BotFacts[]): boolean {
  const routine = routines.find((candidate) => candidate.id === run.routineId);
  const kept = routine ? keptComputer(routine) : keptComputer(run);
  const computer = kept ?? bots.find((bot) => bot.id === run.botId)?.computer;
  return computer !== undefined && THIS_COMPUTER.has(computer);
}

/** How many of a row's occurrences fell at or after `since`. A row without a count stands for its own scheduled time.
 * One whose occurrences began before `since` is pro-rated as if they were evenly spaced from its first to its last,
 * rounded down but at least 1 while its last is inside: for evenly spaced occurrences never more than really fell there. */
export function occurrencesSince(run: Pick<RunFacts, "scheduledFor" | "skipped">, since: number): number {
  const skipped = run.skipped;
  if (!skipped) return run.scheduledFor >= since ? 1 : 0;
  const count = Math.max(1, skipped.count);
  if (skipped.lastAt < since) return 0;
  if (skipped.firstAt >= since) return count;
  return Math.min(count, Math.max(1, Math.floor(count * (skipped.lastAt - since) / (skipped.lastAt - skipped.firstAt))));
}

/** How many scheduled runs were missed in the last 7 days because this computer was asleep or the app was not running,
 * counting only rows closed after at least an hour down and leaving out automations that need this computer. Only the
 * occurrences inside the window count, never a whole downtime that began before it (occurrencesSince). */
export function missedRunsCount({ runs, routines, bots, now }: { runs: readonly RunFacts[]; routines: readonly RoutineFacts[]; bots: readonly BotFacts[]; now: number }): number {
  const since = now - MISSED_RUNS_WINDOW_MS;
  let count = 0;
  for (const run of runs) {
    if (run.status !== "missed" || run.errorParams?.why !== COMPUTER_OFF || run.finishedAt === undefined) continue;
    if (run.finishedAt < since) continue;
    if (run.finishedAt - (run.skipped?.firstAt ?? run.scheduledFor) < MISSED_RUNS_MIN_DOWN_MS) continue;
    if (needsThisComputer(run, routines, bots)) continue;
    count += occurrencesSince(run, since);
  }
  return count;
}

export type MissedRunsAction = "shown" | "clicked" | "dismissed";

export function reportMissedRuns(action: MissedRunsAction): void {
  track("missed_runs_line", { action });
}
