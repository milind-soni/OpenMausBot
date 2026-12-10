import type { Message } from "@/state/store";
import { isCancelledTranscriptRow } from "../../shared/client-cancel";
import { failedTurnCause } from "../../shared/failed-turn";

// A plan step's input is the whole checklist (`- [x]` done, `- [~]` in hand, `- [ ]` to do), so a turn's latest step
// is its plan.

export type PlanMark = "done" | "doing" | "todo";
export interface PlanStep { text: string; mark: PlanMark }

const MARKS: Record<string, PlanMark> = { x: "done", "~": "doing", " ": "todo" };
const LINE = /^- \[([x~ ])\] (.+)$/;
const SHORTENED = "[… preview shortened]";
const PLAN_TOOLS = new Set(["todowrite", "update_plan"]);
const ACP_PLAN = /^Plan: \d+ of \d+ done/;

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
  anchorId: string;
  ids: string[];
  steps: PlanStep[];
  failed: boolean;
  stopped?: Message;
}

/** Rows without a turn id belong to the turn the person's last message began. */
export function taskPlans(messages: readonly Message[]): TaskPlan[] {
  const plans = new Map<string, TaskPlan>();
  let asked = 0;
  let latest: TaskPlan | undefined, latestTurn: string | undefined;
  for (const message of messages) {
    if (message.role === "user") { asked += 1; latest = undefined; continue; }
    if (!isPlanStep(message)) {
      if (message.turnId && latestTurn && message.turnId !== latestTurn) latest = undefined;
      if (latest && isCancelledTranscriptRow(message)) latest.stopped = message;
      else if (latest && message.tool && failedTurnCause(message.tool.name) !== null) latest.failed = true;
      continue;
    }
    const key = message.turnId ?? `after:${asked}`;
    const steps = planSteps(message.tool!.input) ?? [];
    const plan = plans.get(key);
    latestTurn = message.turnId;
    if (plan) { plan.ids.push(message.id); plan.steps = steps; latest = plan; }
    else plans.set(key, latest = { anchorId: message.id, ids: [message.id], steps, failed: false });
  }
  return [...plans.values()];
}

export function planStoppedIds(messages: readonly Message[]): Set<string> {
  return new Set(taskPlans(messages).flatMap((plan) => (plan.steps.length && plan.stopped ? [plan.stopped.id] : [])));
}

export type PlanStepState = "pending" | "running" | "completed" | "failed" | "stopped";

export interface PlanCard {
  state: "running" | "completed" | "failed" | "stopped";
  steps: { text: string; state: PlanStepState }[];
  done: number;
  total: number;
  progress: "determinate" | "indeterminate" | "none";
}

/** A turn that ended on its own is done, whatever its list left unchecked; only a stop or a failure says otherwise. */
export function planCard(plan: Pick<TaskPlan, "steps" | "failed" | "stopped">, live: boolean): PlanCard {
  const total = plan.steps.length;
  const done = plan.steps.filter((step) => step.mark === "done").length;
  const ended = plan.failed ? "failed" : plan.stopped ? "stopped" : null;
  return {
    state: total > 0 && done === total ? "completed" : live ? "running" : ended ?? "completed",
    steps: plan.steps.map((step) => ({
      text: step.text,
      state: step.mark === "done" ? "completed" : step.mark === "todo" ? "pending" : live ? "running" : ended ?? "pending",
    })),
    done,
    total,
    progress: total ? "determinate" : live ? "indeterminate" : "none",
  };
}
