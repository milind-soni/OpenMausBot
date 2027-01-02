// When a routine's checks may hand work to the AI. The checks themselves always run (reminders and the brief need no
// AI); these rules only hold back the one run their items would start, and held items wait for a later check.
import { outcomesNewestFirst } from "./routine-outcomes.ts";
import type { Routine, RoutineRun } from "./routines.ts";

/** The first checks after OpenMausBot starts wait this long, so they never compete with the person's first prompt. */
export const CHECK_BOOT_HOLD_MS = 2 * 60_000;
/** AI runs a routine's checks may start in any 24 hours by default: email triage and meeting prep together. */
export const CHECK_RUNS_PER_DAY = 24;
const DAY_MS = 24 * 60 * 60_000;
const BACKOFF_FIRST_MS = 15 * 60_000;
const BACKOFF_MAX_MS = 4 * 60 * 60_000;

/** Why no AI run may start now: one is already queued or working, the day's runs are used up, or the last ones failed. */
export type CheckHold = "running" | "capped" | "backoff";

const ACTIVE = new Set(["queued", "running", "waiting"]);

/** The daily cap counts from this ledger on the routine row (routines.ts), so a run-history eviction (routine-run-history.ts)
 * never restores allowance. Entries older than a day drop out; the list never outgrows the day's biggest cap. */
export const CHECK_RUN_LEDGER_MAX = 1_440;
export function loadCheckRunTimes(times: unknown, now: number): number[] | undefined {
  if (!Array.isArray(times)) return undefined;
  const kept = times.filter((at): at is number => typeof at === "number" && Number.isSafeInteger(at) && at > now - DAY_MS && at <= now);
  return kept.length ? kept.sort((a, b) => a - b).slice(-CHECK_RUN_LEDGER_MAX) : undefined;
}

type Usage = Pick<Routine, "id" | "checkRunTimes">;
function usage(routine: Usage, runs: readonly RoutineRun[], now: number): number[] {
  const times = routine.checkRunTimes ?? runs.filter((run) => run.routineId === routine.id && run.checkKey !== undefined && !run.manual).map((run) => run.createdAt);
  return loadCheckRunTimes(times, now) ?? [];
}

/** A transfer can be retried. Keep the greater multiplicity of each grant time, including same-ms grants. */
export function mergeCheckUsage(source: Usage, incoming: readonly RoutineRun[], held: Usage | null, existing: readonly RoutineRun[], now: number): number[] | undefined {
  const times = held ? usage(held, existing, now) : [];
  const counts = new Map<number, number>();
  for (const at of times) counts.set(at, (counts.get(at) ?? 0) + 1);
  for (const at of usage(source, incoming, now)) {
    const overlap = counts.get(at) ?? 0;
    if (overlap) counts.set(at, overlap - 1);
    else times.push(at);
  }
  return loadCheckRunTimes(times, now);
}

/** Seed upgraded routines before assigning the new run's checkKey, so the grant is counted exactly once. */
export function recordCheckRun(routine: Usage, now: number, runs: readonly RoutineRun[]): number[] {
  return [...usage(routine, runs, now), now].slice(-CHECK_RUN_LEDGER_MAX);
}

export function checkRunsLeft(runs: readonly RoutineRun[], routine: Pick<Routine, "id" | "maxAiRunsPerDay" | "checkRunTimes">, now: number): number {
  return Math.max(0, (routine.maxAiRunsPerDay ?? CHECK_RUNS_PER_DAY) - usage(routine, runs, now).length);
}

/** The same fraction for every retry of one streak, so a backoff never shortens between ticks. */
function jitter(seed: string): number {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return 0.8 + (hash % 1000) / 2500;
}

/** After `n` failed runs in a row, the next waits 15 minutes doubled n−1 times, at most 4 hours, give or take a fifth.
 * One the person started that failed at its checks, such as on an app that can't be read, says nothing about the AI. */
export function checkBackoffUntil(runs: readonly RoutineRun[], routineId: string): number | null {
  const outcomes = outcomesNewestFirst(runs, routineId).filter((run) => !["pending", "partial", "unknown", "needs_input"].includes(run.businessResult ?? "") && !(run.status === "failed" && run.manual && run.threadId === undefined));
  const streak = outcomes.findIndex((run) => run.status !== "failed");
  const failed = streak < 0 ? outcomes.length : streak;
  if (failed === 0) return null;
  const last = outcomes[0]!;
  const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** (failed - 1)) * jitter(last.id);
  return (last.finishedAt ?? last.createdAt) + wait;
}

export function checkHold(runs: readonly RoutineRun[], routine: Pick<Routine, "id" | "maxAiRunsPerDay" | "checkRunTimes">, now: number, except?: string): CheckHold | undefined {
  if (runs.some((run) => run.routineId === routine.id && run.id !== except && ACTIVE.has(run.status))) return "running";
  if (except !== undefined && runs.some(run => run.id === except && run.routineId === routine.id && run.manual)) return undefined;
  if (checkRunsLeft(runs, routine, now) === 0) return "capped";
  const until = checkBackoffUntil(runs, routine.id);
  return until !== null && until > now ? "backoff" : undefined;
}

/** The routine runs code on each tick before any AI run: its checks or its script. Such a routine never misses a tick
 * and starts an AI run only for what the code hands on. */
export const codeFirst = (routine: { checks?: readonly unknown[]; script?: unknown }): boolean => Boolean(routine.checks || routine.script);
