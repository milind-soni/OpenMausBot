// An automation as three connected steps: what starts it, the bot that does the work, and where its results go.
import { waitsOnTeammates, type Automation } from "@/lib/automations";
import { partlyDone } from "@/lib/routine-display";
import type { RoutineRun } from "@/lib/routines";

export type StepId = "trigger" | "bot" | "result";
export const STEP_IDS: readonly StepId[] = ["trigger", "bot", "result"];

export type StepState = "waiting" | "running" | "needsYou" | "done" | "partial" | "failed" | "skipped";

export interface Point { x: number; y: number }
export type StepPositions = Record<StepId, Point>;

export const STEP_WIDTH = 300;
const GAP = 120;

/** Left to right, the bot a little higher, as the steps read in a sentence. */
export function tidyPositions(): StepPositions {
  return {
    trigger: { x: 0, y: 24 },
    bot: { x: STEP_WIDTH + GAP, y: 0 },
    result: { x: 2 * (STEP_WIDTH + GAP), y: 24 },
  };
}

export const STEP_EDGES: ReadonlyArray<{ id: string; source: StepId; target: StepId }> = [
  { id: "trigger-bot", source: "trigger", target: "bot" },
  { id: "bot-result", source: "bot", target: "result" },
];

const BOT_STATE: Record<RoutineRun["status"], StepState> = {
  queued: "waiting", running: "running", waiting: "needsYou", completed: "done", failed: "failed", cancelled: "skipped", missed: "skipped",
};

function botState(run: RoutineRun): StepState {
  if (partlyDone(run)) return "partial";
  if (run.status === "waiting" && waitsOnTeammates(run)) return "running";
  return BOT_STATE[run.status];
}

/** What one run did at each step. A run that never started leaves the bot and its results untouched; a report that is
 * still waiting for a turn in its chat to end counts as running; a report posted to its chat counts as delivered even
 * when the run failed, and a failed run with no report delivered nothing. */
export function runStates(run: RoutineRun | undefined): Partial<Record<StepId, StepState>> {
  if (!run) return {};
  const bot = botState(run);
  if (run.status === "queued") return { trigger: "waiting" };
  if (run.status === "missed") return { trigger: "skipped" };
  const result: StepState | undefined = run.report?.state === "pending" ? "running"
    : run.report?.state === "posted" ? "done"
      : bot === "failed" || bot === "skipped" ? "skipped"
        : run.report || bot === "done" || bot === "partial" ? "done"
          : undefined;
  return { trigger: "done", bot, ...(result ? { result } : {}) };
}

/** The runs a person can pick on the canvas, newest first: every run that started or was due, not a row that only
 * counts skipped occurrences. */
export function pickableRuns(automation: Pick<Automation, "runs">): RoutineRun[] {
  return automation.runs.filter((run) => run.skipped === undefined || run.skipped.told === true);
}

/** The run the canvas shows: the newest one a person can pick, a queued one included. */
export function shownRun(automation: Pick<Automation, "runs">): RoutineRun | undefined {
  return pickableRuns(automation)[0];
}

/** Steps whose text holds every word of `query`, in canvas order. */
export function matchingSteps(query: string, texts: Record<StepId, string>): StepId[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return STEP_IDS.filter((id) => {
    const text = texts[id].toLocaleLowerCase();
    return words.every((word) => text.includes(word));
  });
}
