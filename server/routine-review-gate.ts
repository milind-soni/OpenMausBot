// Ported from Hermes Agent's rule that scheduled runs never feed a review fork back into
// itself (cron/scheduler.py skip_background_review, MIT, Copyright (c) 2025 Nous Research),
// with a once-a-day cap per routine added for OpenMausBot.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { SKILL_REVIEW_MARKER } from "./skill-review.ts";

export interface RoutineReviewGate {
  open(run: { routineId: string; prompt?: string; turnText?: string }): boolean;
  take(routineId: string): boolean;
}

export const localDay = (at: number) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

export const isReviewRun = (run: { prompt?: string; turnText?: string }) =>
  [run.prompt, run.turnText].some((text) => typeof text === "string" && text.includes(SKILL_REVIEW_MARKER));

/** Security invariant: a routine runs with no one watching and can carry outside text such as mail or invites, so a
 * review of its conversation only proposes a skill change for the owner to confirm and never applies one itself. */
export function reviewApplyLevel<Level>(direct: Level | null, routineRun: boolean): Level | "propose" | null {
  return direct && routineRun ? "propose" : direct;
}

export function createRoutineReviewGate(deps: { statePath: string; now?: () => number }): RoutineReviewGate {
  const now = () => deps.now?.() ?? Date.now();
  const days = new Map<string, string>();
  try {
    const parsed = JSON.parse(readFileSync(deps.statePath, "utf8")) as { days?: unknown };
    if (parsed.days && typeof parsed.days === "object") {
      for (const [routineId, day] of Object.entries(parsed.days)) if (typeof day === "string") days.set(routineId, day);
    }
  } catch {
  }
  const save = (): boolean => {
    const today = localDay(now());
    for (const [routineId, day] of days) if (day !== today) days.delete(routineId);
    try {
      mkdirSync(dirname(deps.statePath), { recursive: true, mode: 0o700 });
      writeFileAtomic(deps.statePath, `${JSON.stringify({ version: 1, days: Object.fromEntries(days) })}\n`, { mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  };
  return {
    open(run) {
      return Boolean(run.routineId) && !isReviewRun(run) && days.get(run.routineId) !== localDay(now());
    },
    take(routineId) {
      const today = localDay(now());
      if (!routineId || days.get(routineId) === today) return false;
      const before = days.get(routineId);
      days.set(routineId, today);
      if (save()) return true;
      if (before === undefined) days.delete(routineId);
      else days.set(routineId, before);
      return false;
    },
  };
}
