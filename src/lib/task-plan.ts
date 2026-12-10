import type { Message } from "@/state/store";
import { isCancelledTranscriptRow } from "../../shared/client-cancel";
import { failedTurnCause } from "../../shared/failed-turn";

// An engine's own plan reaches the transcript as tool steps whose input is the checklist server/drivers/plan-checklist.ts
// writes: `- [x]` done, `- [~]` in hand, `- [ ]` still to do. Each step carries the whole list, so one turn's steps are
// one plan, read from its latest step and drawn where its first one stands.

export type PlanMark = "done" | "doing" | "todo";
export interface PlanStep { text: string; mark: PlanMark }

const MARKS: Record<string, PlanMark> = { x: "done", "~": "doing", " ": "todo" };
const LINE = /^- \[([x~ ])\] (.+)$/;
/** server/tool-summary.ts ends a long preview with this line; the steps above it still read. */
const SHORTENED = "[… preview shortened]";
/** Claude's TodoWrite and Codex's plan update, as their steps are named. */
const PLAN_TOOLS = new Set(["todowrite", "update_plan"]);
/** An ACP plan step is named by its progress line (server/drivers/acp/session-reports.ts). */
const ACP_PLAN = /^Plan: \d+ of \d+ done/;

/** The steps a checklist holds; null when any line is something else. */
export function planSteps(input: string | undefined): PlanStep[] | null {
  const lines = (input ?? "").split("\n").filter((line) => line.trim() && line.trim() !== SHORTENED);
  const steps = lines.flatMap((line) => {
    const match = LINE.exec(line);
    return match ? [{ text: match[2]!, mark: MARKS[match[1]!]! }] : [];
  });
  return steps.length && steps.length === lines.length ? steps : null;
}

export function isPlanStep(message: Message): boolean {
  const tool = message.kind === "activity" ? message.tool : undefined;
  if (!tool) return false;
  return PLAN_TOOLS.has(tool.name.toLowerCase()) || (ACP_PLAN.test(tool.name) && planSteps(tool.input) !== null);
}

export interface TaskPlan {
  /** The first plan step of the turn: where the card stands. */
  anchorId: string;
  /** Every plan step of the turn, oldest first. */
  ids: string[];
  /** The latest list; empty when the engine named a plan without readable steps. */
  steps: PlanStep[];
  /** The turn failed after this plan was written. */
  failed: boolean;
  /** The row that says the turn was stopped, when it was: the card says it in its foot instead. */
  stopped?: Message;
}

/** One plan per turn. Rows without a turn id belong to the turn the person's last message began. */
export function taskPlans(messages: readonly Message[]): TaskPlan[] {
  const plans = new Map<string, TaskPlan>();
  let asked = 0;
  let latest: TaskPlan | undefined;
  for (const message of messages) {
    if (message.role === "user") { asked += 1; latest = undefined; continue; }
    if (!isPlanStep(message)) {
      if (latest && isCancelledTranscriptRow(message)) latest.stopped = message;
      else if (latest && message.tool && failedTurnCause(message.tool.name) !== null) latest.failed = true;
      continue;
    }
    const key = message.turnId ?? `after:${asked}`;
    const steps = planSteps(message.tool!.input) ?? [];
    const plan = plans.get(key);
    if (plan) { plan.ids.push(message.id); plan.steps = steps; latest = plan; }
    else plans.set(key, latest = { anchorId: message.id, ids: [message.id], steps, failed: false });
  }
  return [...plans.values()];
}

/** The stopped rows a plan card speaks for. A plan with no steps draws no card, so its row stays. */
export function planStoppedIds(messages: readonly Message[]): Set<string> {
  return new Set(taskPlans(messages).flatMap((plan) => (plan.steps.length && plan.stopped ? [plan.stopped.id] : [])));
}

export type PlanStepState = "pending" | "running" | "completed" | "failed" | "stopped";

export interface PlanCard {
  state: "running" | "completed" | "failed" | "stopped";
  steps: { text: string; state: PlanStepState }[];
  done: number;
  total: number;
  /** Determinate while the list is known, indeterminate while a live turn has named no steps, none otherwise. */
  progress: "determinate" | "indeterminate" | "none";
}

/** What the card shows. The engines only say done, in hand and to do: a step still in hand when its turn ended reads
 * as failed when the turn failed, and as stopped (not finished) otherwise. */
export function planCard(plan: Pick<TaskPlan, "steps" | "failed">, live: boolean): PlanCard {
  const total = plan.steps.length;
  const done = plan.steps.filter((step) => step.mark === "done").length;
  const completed = total > 0 && done === total;
  const ended = plan.failed ? "failed" : "stopped";
  return {
    state: completed ? "completed" : live ? "running" : ended,
    steps: plan.steps.map((step) => ({
      text: step.text,
      state: step.mark === "done" ? "completed" : step.mark === "todo" ? "pending" : live ? "running" : ended,
    })),
    done,
    total,
    progress: total ? "determinate" : live ? "indeterminate" : "none",
  };
}
