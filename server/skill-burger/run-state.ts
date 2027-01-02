// Paused Skill Burger runs, one small file each, found by the run's id. Security invariant: a resume is taken once (the
// file is moved aside before the run goes on, so two resumes of one pause never both run its side effects), only by the
// bot that started it, and only within a day (a week for a run stopped at a failed step, so it can still go on from there).
import { createRunStore, type LeaseOptions } from "./run-lease.ts";
import type { RunState } from "./runner.ts";

export const RUN_STATE_TTL_MS = 24 * 60 * 60_000;
export const FAILED_RUN_TTL_MS = 7 * RUN_STATE_TTL_MS;

export function createRunStates(dir: string, now: () => number = Date.now, options: LeaseOptions = {}) {
  const { waiting, ...store } = createRunStore<RunState>(dir, now, options, {
    extension: "json",
    encode: (state) => JSON.stringify(state),
    decode(bytes) {
      const state = JSON.parse(bytes.toString("utf8")) as RunState | null;
      if (!state?.waiting || !state.args || !state.results || !Array.isArray(state.workflow?.steps)) return null;
      if (state.delegation && !Array.isArray(state.delegation.requests)) return null;
      return state;
    },
    minTtl: RUN_STATE_TTL_MS,
    ttl: (state) => state.waiting?.type === "failed" ? FAILED_RUN_TTL_MS : RUN_STATE_TTL_MS,
  });
  return {
    ...store,
    waitingIn(threadId: string, handoffs: readonly string[]): RunState | null {
      let newest: RunState | null = null;
      for (const seen of waiting()) {
        if (seen.threadId !== threadId || seen.waiting?.type !== "teammates") continue;
        if (!seen.delegation?.requests.some((request) => handoffs.includes(request?.requestId))) continue;
        if (!newest || seen.createdAt > newest.createdAt) newest = seen;
      }
      return newest;
    },
  };
}
