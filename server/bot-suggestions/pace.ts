import { SUGGESTION_LEVELS } from "../../shared/suggestion-level.ts";
import { isRealTime } from "../ai-answer.ts";
import { zonedInstant } from "../host/check-back-time.ts";
import { validZone } from "../host/check-plan.ts";
import { localTime } from "./prompts.ts";
import type { SuggestionRow, SuggestionState } from "./state.ts";
import type { SuggestionLevel } from "./types.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const OPENS = "09:00";
const CLOSES = "21:00";
const QUIET_MS = 45 * MINUTE;
const LOOK_ANYWAY_MS = 3 * HOUR;
const LOOKS_A_DAY = 4;
const ALERT_LEAD_MS = 3 * HOUR;
const KEEP_MS = 30 * DAY;
const STOP_AFTER_MS = 14 * DAY;
const MISSES_A_STEP = 3;
/** Suggestions a day; for "fewer", in 7 days. */
const ROOM: Record<SuggestionLevel, number> = { off: 0, fewer: 2, normal: 1, more: 3 };

/** A full hour of the person's clock, `days` after the local day `at` falls on. */
export function clock(at: number, days: number, hour: number, zone: string | undefined): number {
  const [year, month, day] = localTime(zone)(at).date.split("-").map(Number) as [number, number, number];
  return zonedInstant({ year, month, day: day + days, hour, minute: 0 }, validZone(zone) ?? "UTC");
}

/** `at`, or the next 9:00 when it is outside the hours. */
export function withinHours(at: number, zone: string | undefined): number {
  const { time } = localTime(zone)(at);
  return time < OPENS ? clock(at, 0, 9, zone) : time >= CLOSES ? clock(at, 1, 9, zone) : at;
}

/** The instant of a `Dated.due`: 17:00 for a day alone, the end of the gap for an hour the clocks skip, the first of a doubled one. */
export function dueAtOf(due: string, zone: string | undefined): number | null {
  const wanted = due.includes("T") ? due : `${due}T17:00`;
  if (!/^20[0-8]\d-\d\d-\d\dT\d\d:\d\d$/.test(wanted) || !isRealTime(wanted)) return null;
  const [year, month, day, hour, minute] = wanted.split(/\D/).map(Number) as [number, number, number, number, number];
  let at = zonedInstant({ year, month, day, hour, minute }, validZone(zone) ?? "UTC");
  const local = localTime(zone);
  const reads = (ms: number) => `${local(ms).date}T${local(ms).time}`;
  // zonedInstant takes a skipped 2:30 to 3:30; the gap ends at 3:00.
  while (reads(at - MINUTE) >= wanted) at -= MINUTE;
  return at;
}

/** `wroteSince` says whether the person wrote in the row's chat within a day of it. */
export function settle(state: SuggestionState, now: number, wroteSince: (row: SuggestionRow) => boolean): SuggestionState {
  return {
    ...state,
    rows: state.rows.filter((row) => Math.abs(now - row.at) <= KEEP_MS).map((row) => {
      if (row.outcome) return row;
      const outcome = wroteSince(row) ? "taken" : now - row.at >= DAY ? "none" : undefined;
      return outcome ? { ...row, outcome, settledAt: now } : row;
    }),
    dated: state.dated.filter((item) => item.dueAt > now && item.dueAt - now <= KEEP_MS),
  };
}

/** The person's choice, one step down for every 3 in a row not taken, never under "fewer". */
export function levelNow(chosen: SuggestionLevel, rows: readonly SuggestionRow[]): SuggestionLevel {
  let misses = 0;
  for (const row of [...rows].sort((a, b) => a.at - b.at)) {
    if (row.outcome === "taken") misses = 0;
    else if (row.outcome && !row.urgent) misses += 1;
  }
  const level = SUGGESTION_LEVELS.indexOf(chosen);
  return SUGGESTION_LEVELS[Math.min(level, Math.max(1, level - Math.floor(misses / MISSES_A_STEP)))]!;
}

/** 14 days with at least two suggestions and no answer to any, since the looks last started again. An answer counts from when it came, so one to an old card starts them again. */
export function shouldStop({ rows, restartedAt = -Infinity }: SuggestionState, now: number): boolean {
  const since = Math.max(restartedAt, ...rows.filter((row) => row.outcome === "taken" || row.outcome === "declined").map((row) => row.settledAt ?? row.at));
  const waiting = rows.filter((row) => (!row.outcome || row.outcome === "none") && row.at > since);
  return waiting.length >= 2 && now - Math.min(...waiting.map((row) => row.at)) >= STOP_AFTER_MS;
}

function hasRoom(level: SuggestionLevel, rows: readonly SuggestionRow[], now: number, zone: string | undefined): boolean {
  const local = localTime(zone);
  const today = local(now).date;
  const counted = rows.filter((row) => !row.urgent && (level === "fewer" ? now - row.at < 7 * DAY : local(row.at).date === today));
  return counted.length < ROOM[level];
}

const wantsNone = (input: { state: SuggestionState; chosen: SuggestionLevel }) => input.chosen === "off" || input.state.stoppedAt !== undefined;
const looksUsedUp = ({ looks }: SuggestionState, at: number, zone: string | undefined) => looks.day === localTime(zone)(at).date && looks.count >= LOOKS_A_DAY;

type LookInput = { state: SuggestionState; chosen: SuggestionLevel; now: number; zone: string | undefined; news: readonly string[]; lastPersonAt: number | undefined; anyBusy: boolean };

/** What a look needs whatever is new: the setting, no bot at work, the hours, and one of the day's looks left. */
export const mayLook = (input: Omit<LookInput, "news" | "lastPersonAt">): boolean =>
  !wantsNone(input) && !input.anyBusy && withinHours(input.now, input.zone) === input.now && !looksUsedUp(input.state, input.now, input.zone);

/** The AI account to look at now, or null. `datedOnly`: the pace has no room, so the look keeps only dated items. */
export function lookNow(input: LookInput): { instanceId: string; datedOnly: boolean } | null {
  const { state, chosen, now, zone, lastPersonAt } = input;
  const lastSeen = (instanceId: string) => state.seen[instanceId] ?? -1;
  const [instanceId] = [...input.news].sort((a, b) => lastSeen(a) - lastSeen(b));
  if (instanceId === undefined || !mayLook(input)) return null;
  const quiet = lastPersonAt === undefined || now - lastPersonAt >= QUIET_MS;
  const longAgo = state.lastLookAt !== undefined && now - state.lastLookAt >= LOOK_ANYWAY_MS;
  if (!(quiet || longAgo)) return null;
  const sinceRestart = state.rows.filter((row) => row.at > (state.restartedAt ?? 0));
  return { instanceId, datedOnly: !hasRoom(levelNow(chosen, sinceRestart), state.rows, now, zone) };
}

/** When to alert about something due: 3 hours before, inside the hours, or null once there is no such time left before it. */
export function alertAt(dueAt: number, now: number, zone: string | undefined): number | null {
  const local = localTime(zone);
  let at = dueAt - ALERT_LEAD_MS;
  const { time } = local(at);
  if (time < OPENS) at = local(dueAt).time >= "10:00" ? clock(dueAt, 0, 9, zone) : clock(dueAt, -1, 20, zone);
  else if (time >= CLOSES) at = clock(at, 0, 20, zone);
  if (at <= now) at = withinHours(now, zone);
  return at < dueAt ? at : null;
}

/** When to wake a sleeping Cloud, at most once a day: for a dated item that alerts by the day of the next look, else for that look. */
export function nextWakeAt(input: Omit<LookInput, "anyBusy">): number | null {
  const { state, now, zone, lastPersonAt } = input;
  const dayOf = (at: number) => localTime(zone)(at).date;
  if (wantsNone(input)) return null;
  const from = state.wokeOn === dayOf(now) ? clock(now, 1, 9, zone) : now;
  const alerts = state.dated.flatMap((item) => alertAt(item.dueAt, from, zone) ?? []);
  const alert = alerts.length ? Math.min(...alerts) : null;
  if (!input.news.length) return alert;
  let look = withinHours(Math.max(from, (lastPersonAt ?? -Infinity) + QUIET_MS), zone);
  if (looksUsedUp(state, look, zone)) look = clock(look, 1, 9, zone);
  return alert !== null && dayOf(alert) <= dayOf(look) ? alert : look;
}
