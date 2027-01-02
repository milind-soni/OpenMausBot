// What a routine's schedule is and when it next runs: parsed from input, loaded from disk, cloned and merged on edits.
import { AFTER_RESET_MS, type LimitResetSchedule, type LimitResetScheduleInput } from "../shared/limit-reset.ts";
import { normalizeCronSchedule, nextCronRuns, type RoutineCronSchedule } from "../shared/routine-schedule.ts";
import type { RoutineIntervalWindow } from "../shared/routines.ts";
import { clockMinutes, INTERVAL_RESTRICTION_SEARCH_MS, intervalAllowsOccurrence, intervalHasRestrictions, MAX_DATE_MS, nextAlignedInterval } from "./routine-intervals.ts";

export interface RoutineIntervalSchedule {
  type: "interval";
  everyMinutes: number;
  anchorAt: number;
  /** Local weekdays (`0` is Sunday). Missing means every day. */
  weekdays?: number[];
  window?: RoutineIntervalWindow;
  endsAt?: number;
}

export type RoutineIntervalScheduleInput = Omit<RoutineIntervalSchedule, "weekdays" | "window" | "endsAt"> & {
  weekdays?: number[] | null;
  window?: RoutineIntervalWindow | null;
  endsAt?: number | null;
};

export type RoutineSchedule =
  | { type: "event" }
  | { type: "once"; at: number }
  | { type: "daily"; time: string; weekdays: number[] }
  | RoutineCronSchedule
  | RoutineIntervalSchedule
  | LimitResetSchedule;

export type RoutineScheduleInput =
  | Exclude<RoutineSchedule, RoutineIntervalSchedule | LimitResetSchedule>
  | RoutineIntervalScheduleInput
  | LimitResetScheduleInput;

export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

export function cleanDays(days: unknown): number[] {
  if (!Array.isArray(days)) return ALL_DAYS;
  const out = [...new Set(days.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  return out.length ? out : ALL_DAYS;
}

export function cloneSchedule(schedule: RoutineSchedule): RoutineSchedule {
  if (schedule.type === "event") return { type: "event" };
  if (schedule.type === "once") return { type: "once", at: schedule.at };
  if (schedule.type === "cron" || schedule.type === "limit_reset") return { ...schedule };
  if (schedule.type === "interval") {
    return {
      type: "interval",
      everyMinutes: schedule.everyMinutes,
      anchorAt: schedule.anchorAt,
      ...(schedule.weekdays ? { weekdays: [...schedule.weekdays] } : {}),
      ...(schedule.window ? { window: { ...schedule.window } } : {}),
      ...(schedule.endsAt === undefined ? {} : { endsAt: schedule.endsAt }),
    };
  }
  return { type: "daily", time: schedule.time, weekdays: [...schedule.weekdays] };
}

function cleanIntervalWeekdays(value: unknown): number[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > ALL_DAYS.length) {
    throw new Error("Choose at least one valid interval day");
  }
  if (value.some((day) => typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6)) {
    throw new Error("Interval days must be whole numbers from 0 to 6");
  }
  if (new Set(value).size !== value.length) throw new Error("Choose each interval day only once");
  const weekdays = [...value].sort((a, b) => a - b);
  return weekdays.length === ALL_DAYS.length ? undefined : weekdays;
}

function cleanIntervalWindow(value: unknown, everyMinutes: number): RoutineIntervalWindow | undefined {
  if (value == null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Choose a valid interval time window");
  }
  const candidate = value as Partial<RoutineIntervalWindow>;
  const start = typeof candidate.start === "string" ? candidate.start : "";
  const end = typeof candidate.end === "string" ? candidate.end : "";
  const startMinutes = clockMinutes(start);
  const endMinutes = clockMinutes(end);
  if (startMinutes == null || endMinutes == null) {
    throw new Error("Interval window times must use HH:MM");
  }
  if (startMinutes >= endMinutes) {
    throw new Error("Interval window must start before it ends on the same day");
  }
  if (endMinutes - startMinutes < everyMinutes) {
    throw new Error("Interval window must be at least as long as the interval");
  }
  return { start, end };
}

function cleanIntervalEndsAt(value: unknown, anchorAt: number): number | undefined {
  if (value == null) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < anchorAt ||
    value > MAX_DATE_MS
  ) {
    throw new Error("Choose a valid interval end time after its start");
  }
  return value;
}

export class RoutineScheduleError extends Error {
  readonly status = 400;
}

const ENGINE_ID = /^[\w.:-]{1,128}$/;

function parseSchedule(schedule: RoutineScheduleInput, after: number): RoutineSchedule {
  if (schedule?.type === "event") { if (Object.keys(schedule).some(key => key !== "type")) throw new RoutineScheduleError("Event schedules accept only type"); return { type: "event" }; }
  if (schedule?.type === "cron") return normalizeCronSchedule(schedule, after);
  if (schedule?.type === "limit_reset") {
    const engine = typeof schedule.engine === "string" ? schedule.engine.trim() : "";
    if (!ENGINE_ID.test(engine)) throw new Error("Choose which AI's limit to wait for");
    if (schedule.repeat !== undefined && schedule.repeat !== "once" && schedule.repeat !== "every_reset") throw new Error("Choose once or every reset");
    const at = typeof schedule.at === "number" && Number.isSafeInteger(schedule.at) && schedule.at > 0 && schedule.at <= MAX_DATE_MS ? schedule.at : null;
    return { type: "limit_reset", engine, repeat: schedule.repeat ?? "once", at };
  }
  if (schedule?.type === "once") {
    const at = Number(schedule.at);
    if (!Number.isFinite(at) || Math.abs(at) > MAX_DATE_MS) throw new Error("Choose a valid date and time");
    return { type: "once", at };
  }
  if (schedule?.type === "daily") {
    const time = String(schedule.time ?? "");
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("Time must use HH:MM");
    return { type: "daily", time, weekdays: cleanDays(schedule.weekdays) };
  }
  if (schedule?.type === "interval") {
    const { everyMinutes, anchorAt } = schedule;
    if (typeof everyMinutes !== "number" || !Number.isInteger(everyMinutes) || everyMinutes < 5 || everyMinutes > 1_440) {
      throw new Error("Interval must be a whole number from 5 to 1440 minutes");
    }
    if (
      typeof anchorAt !== "number" ||
      !Number.isSafeInteger(anchorAt) ||
      anchorAt < 0 ||
      anchorAt > MAX_DATE_MS
    ) {
      throw new Error("Choose a valid interval start time");
    }
    const weekdays = cleanIntervalWeekdays(schedule.weekdays);
    const window = cleanIntervalWindow(schedule.window, everyMinutes);
    const endsAt = cleanIntervalEndsAt(schedule.endsAt, anchorAt);
    return {
      type: "interval",
      everyMinutes,
      anchorAt,
      ...(weekdays ? { weekdays } : {}),
      ...(window ? { window } : {}),
      ...(endsAt === undefined ? {} : { endsAt }),
    };
  }
  throw new Error("Choose a supported schedule");
}

export function cleanSchedule(schedule: RoutineScheduleInput, after: number): RoutineSchedule {
  try { return parseSchedule(schedule, after); }
  catch (error) { throw new RoutineScheduleError((error as Error).message); }
}

export function loadSchedule(value: unknown, after: number): RoutineSchedule | null {
  try {
    return cleanSchedule(value as RoutineScheduleInput, after);
  } catch {
    return null;
  }
}

export function nextOccurrence(schedule: RoutineSchedule, after: number): number | null {
  if (schedule.type === "event") return null;
  if (schedule.type === "once") return schedule.at > after ? schedule.at : null;
  if (schedule.type === "limit_reset") return schedule.at !== null && schedule.at > after ? schedule.at : null;
  if (schedule.type === "cron") return nextCronRuns(schedule, after, 1)[0] ?? null;
  if (schedule.type === "interval") {
    const intervalMs = schedule.everyMinutes * 60_000;
    let candidate = nextAlignedInterval(schedule, after);
    if (!intervalHasRestrictions(schedule)) return candidate;
    const maxCandidates = Math.ceil(INTERVAL_RESTRICTION_SEARCH_MS / intervalMs) + 2;
    for (let checked = 0; candidate !== null && checked < maxCandidates; checked++) {
      if (schedule.endsAt !== undefined && candidate > schedule.endsAt) return null;
      if (intervalAllowsOccurrence(schedule, candidate)) return candidate;
      const next = candidate + intervalMs;
      candidate = Number.isSafeInteger(next) && next <= MAX_DATE_MS ? next : null;
    }
    return null;
  }
  const [hour, minute] = schedule.time.split(":").map(Number);
  const weekdays = new Set(cleanDays(schedule.weekdays));
  for (let offset = 0; offset <= 8; offset++) {
    const d = new Date(after);
    d.setDate(d.getDate() + offset);
    d.setHours(hour, minute, 0, 0);
    if (d.getTime() > after && weekdays.has(d.getDay())) return d.getTime();
  }
  return null;
}

export function mergeScheduleUpdate(
  current: RoutineSchedule,
  incoming: RoutineScheduleInput,
): RoutineScheduleInput {
  if (current.type !== "interval" || incoming.type !== "interval") return incoming;
  const merged: RoutineIntervalScheduleInput = { ...incoming };
  if (!Object.hasOwn(incoming, "weekdays") && current.weekdays) {
    merged.weekdays = [...current.weekdays];
  }
  if (!Object.hasOwn(incoming, "window") && current.window) {
    merged.window = { ...current.window };
  }
  if (!Object.hasOwn(incoming, "endsAt") && current.endsAt !== undefined) {
    merged.endsAt = current.endsAt;
  }
  return merged;
}

/** When a limit-reset routine runs: just after the engine's reset, or null while that is not known. A routine never
 * runs twice for one reset, so its time must come after the run it already had. */
export function limitResetOccurrence(resetsAt: number | null, lastRunFor?: number): number | null {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return null;
  const at = resetsAt + AFTER_RESET_MS;
  return lastRunFor !== undefined && at <= lastRunFor ? null : at;
}

export function noFutureResumeMessage(schedule: RoutineSchedule): string {
  if (schedule.type === "interval") {
    return "That interval routine has no future runs. Choose a later end time or remove the end restriction before resuming.";
  }
  if (schedule.type === "once") {
    return "That one-time routine's scheduled time has passed. Update it to a new future time before resuming.";
  }
  return "That routine has no future runs. Update its schedule before resuming.";
}

export function initialOccurrence(schedule: RoutineSchedule, now: number): number | null {
  if (schedule.type === "once" || schedule.type === "limit_reset") return schedule.at;
  return nextOccurrence(schedule, now);
}

/** Local daily and restricted interval routines whose next run moved with a time-zone change. */
export function rescheduledLocalTimes<T extends { enabled: boolean; nextRunAt: number | null; schedule: RoutineSchedule }>(routines: T[], now: number): T[] {
  return routines.filter((routine) => {
    const local = routine.schedule.type === "daily" || (routine.schedule.type === "interval" && intervalHasRestrictions(routine.schedule));
    if (!routine.enabled || routine.nextRunAt == null || !local) return false;
    const next = nextOccurrence(routine.schedule, now);
    if (next === routine.nextRunAt) return false;
    routine.nextRunAt = next;
    return true;
  });
}
