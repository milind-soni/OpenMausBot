// The engines' usage limits as the app shows them: "Claude: 92% used · resets 3:40 PM", the calendar's reset markers,
// and the automations due before a reset. One shared poll of /api/limit-resets feeds every place that shows them.
import { useEffect, useState } from "react";

import { AFTER_RESET_MS, NEAR_LIMIT_PERCENT, nearLimit, type EngineLimit, type EngineLimitsReport, type LimitResetSchedule, type LimitWindowName, type LimitWindowUsage } from "../../shared/limit-reset";
import { ANTIGRAVITY_ALLOWANCE_NAMES, antigravityQuotaFamily } from "../../shared/antigravity-quota";
import { intlLocale, t } from "@/lib/i18n";
import type { Routine } from "@/lib/routines";
import { unlessRefused } from "@/lib/admin-scope";
import { api } from "@/state/store";

export { AFTER_RESET_MS, nearLimit, NEAR_LIMIT_PERCENT, isLimitResetSchedule, type EngineLimit, type LimitResetSchedule } from "../../shared/limit-reset";

const POLL_MS = 60_000;
const names = new Map<string, string>();
let report: EngineLimitsReport | null = null;
let loading: Promise<void> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let onVisibilityChange: (() => void) | null = null;
const listeners = new Set<(next: EngineLimitsReport) => void>();

/** "Claude", "Codex", or the engine's own name; an engine the server has not named yet reads as its id, capitalised. */
export function engineName(engine: string): string {
  return names.get(engine) ?? (engine.charAt(0).toUpperCase() + engine.slice(1));
}

/** A server that predates limit resets answers without engines: that reads as none. */
export function rememberLimits(next: Partial<EngineLimitsReport> | null | undefined): void {
  report = { checkedAt: next?.checkedAt ?? 0, engines: Array.isArray(next?.engines) ? next.engines : [] };
  for (const limit of report.engines) names.set(limit.engine, limit.name);
  for (const listener of listeners) listener(report);
}

function readLimits(request: () => Promise<EngineLimitsReport>): Promise<void> {
  return unlessRefused("/api/limit-resets", request, null)
    .then((next) => { if (next) rememberLimits(next); }, () => undefined);
}

/** A person's refresh always asks again; a background read joins the one already on its way. */
export function loadLimits(refresh = false): Promise<void> {
  if (refresh) return readLimits(() => api<EngineLimitsReport>("/api/limit-resets?refresh=1"));
  loading ??= readLimits(() => api<EngineLimitsReport>("/api/limit-resets", { background: true })).finally(() => { loading = null; });
  return loading;
}

/** "Try again now": the server ends the engine's limit hold, so the next turn goes to it; a refusal holds it again. */
export async function releaseLimit(engine: string): Promise<void> {
  rememberLimits(await api<EngineLimitsReport>("/api/limit-resets/release", { method: "POST", body: JSON.stringify({ engine }) }));
}

/** When the server last read the engines' usage; 0 before any read. */
export const limitsCheckedAt = () => report?.checkedAt ?? 0;

/** Every engine's limit, kept fresh while something on screen shows it. `enabled` false reads nothing: another place's
 * engine is never this computer's to ask about. */
export function useEngineLimits(enabled = true): EngineLimit[] {
  const [engines, setEngines] = useState<EngineLimit[]>(() => report?.engines ?? []);
  useEffect(() => {
    if (!enabled) return;
    const listener = (next: EngineLimitsReport) => setEngines(next.engines);
    listeners.add(listener);
    if (report) setEngines(report.engines);
    void loadLimits();
    if (!timer) {
      timer = setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        void loadLimits();
      }, POLL_MS);
    }
    if (!onVisibilityChange && typeof document !== "undefined") {
      onVisibilityChange = () => {
        if (document.visibilityState === "visible" && (!report || Date.now() - limitsCheckedAt() >= POLL_MS)) {
          void loadLimits();
        }
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        if (timer) { clearInterval(timer); timer = null; }
        if (onVisibilityChange && typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibilityChange);
          onVisibilityChange = null;
        }
      }
    };
  }, [enabled]);
  return engines;
}

/** A clock time today, or a weekday and time further out. */
export function resetTime(at: number, now = Date.now()): string {
  const date = new Date(at);
  const sameDay = date.toDateString() === new Date(now).toDateString();
  return date.toLocaleString(intlLocale(), sameDay ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
}

/** "Claude: 92% used · resets 3:40 PM", or "Claude: at its limit · resets 3:40 PM"; a screen reader's copy joins with a comma. */
export function limitLine(limit: EngineLimit, now = Date.now(), separator = " · "): string {
  const engine = limit.meter ? t("limits.meterName", { engine: limit.name, meter: limit.meter }) : limit.name;
  const used = limit.blocked ? t("limits.atLimit", { engine }) : t("limits.used", { engine, percent: Math.round(limit.usedPercent ?? 0) });
  return limit.resetsAt !== null && limit.resetsAt > now ? `${used}${separator}${t("limits.resets", { time: resetTime(limit.resetsAt, now) })}` : used;
}

/** An engine whose windows are its own, so its reset is the engine's; Antigravity's are one model group's each, shown only. */
export const timesEngineReset = (limit: EngineLimit) => !limit.meter;

export const nearLimitEngines = (engines: readonly EngineLimit[]) => engines.filter((limit) => timesEngineReset(limit) && nearLimit(limit));

export type UsageTone = "fine" | "near" | "out";

export const USAGE_BARS = 4;

/** An engine that reports usage; API keys and local models report none, and show nothing. */
export const reportsUsage = (limit: EngineLimit | undefined): limit is EngineLimit => Boolean(limit && (limit.blocked || limit.usedPercent !== null));

export function usageTone(limit: Pick<EngineLimit, "usedPercent" | "blocked">): UsageTone {
  if (limit.blocked || (limit.usedPercent ?? 0) >= 100) return "out";
  return nearLimit(limit) ? "near" : "fine";
}

/** Filled bars for the share of the deciding window left: none at the limit, one through the near-limit band, so a
 * single bar is always the warning one, and the room above that band in equal thirds: 2, 3, then 4 above 70% left. */
export function usageBars(limit: Pick<EngineLimit, "usedPercent" | "blocked">): number {
  const tone = usageTone(limit);
  if (tone !== "fine") return tone === "near" ? 1 : 0;
  const band = 100 - NEAR_LIMIT_PERCENT;
  const third = (100 - band) / 3;
  const left = 100 - (limit.usedPercent ?? 0);
  return left > band + 2 * third ? 4 : left > band + third ? 3 : 2;
}

export interface UsageRow {
  window: LimitWindowName;
  /** Whole percent left, 0–100. */
  left: number;
  resetsAt: number | null;
  tone: UsageTone;
  /** The window's own allowance when it is not the whole engine's (LimitWindowUsage.meter). */
  meter?: string;
}

/** One Antigravity model group's limit for `model`, or `limit` unchanged when no single group matches. */
export function limitForModel(limit: EngineLimit, model: string | undefined): EngineLimit {
  const id = model?.trim();
  const windows = limit.windows;
  if (limit.blocked || limit.driver !== "antigravity" || !id || id === "default" || id === "auto" || !windows?.length) return limit;
  const family = antigravityQuotaFamily(id);
  const byMeter = (name: string) => windows.filter((entry) => entry.meter?.toLowerCase() === name.toLowerCase());
  let matched = byMeter(ANTIGRAVITY_ALLOWANCE_NAMES[family]);
  if (!matched.length) {
    const meters = [...new Set(windows.map((entry) => entry.meter).filter((meter): meter is string => Boolean(meter)))];
    if (family !== "shared") {
      const base = byMeter(ANTIGRAVITY_ALLOWANCE_NAMES.gemini);
      const gemini = meters.filter((meter) => /^gemini\b/iu.test(meter));
      matched = base.length ? base : gemini.length === 1 ? byMeter(gemini[0]!) : [];
    } else {
      const other = meters.filter((meter) => !/^gemini\b/iu.test(meter));
      if (other.length === 1) matched = byMeter(other[0]!);
    }
  }
  if (!matched.length) return limit;
  const deciding = decidingWindow(matched);
  return { ...limit, meter: deciding.meter, window: deciding.window, usedPercent: deciding.usedPercent, resetsAt: deciding.resetsAt, windows: matched };
}

function decidingWindow(windows: readonly LimitWindowUsage[]): LimitWindowUsage {
  const full = windows.filter((entry) => entry.usedPercent >= 100);
  if (full.length) {
    const latest = full.reduce((left, right) => (right.resetsAt ?? 0) > (left.resetsAt ?? 0) ? right : left);
    const resetsAt = full.some((entry) => entry.resetsAt === null) ? null : latest.resetsAt;
    return { ...latest, usedPercent: 100, resetsAt };
  }
  return [...windows].sort((left, right) => right.usedPercent - left.usedPercent || (left.resetsAt ?? Infinity) - (right.resetsAt ?? Infinity))[0]!;
}

/** One row per window the engine reported, or the deciding window alone from a server that sends no list. A blocked
 * engine's deciding window is at its limit until the engine's own reset, which a refusal can name apart from usage. */
export function usageRows(limit: EngineLimit): UsageRow[] {
  const windows = limit.windows?.length ? limit.windows : reportsUsage(limit)
    ? [{ window: limit.window ?? "other", usedPercent: limit.usedPercent ?? 100, resetsAt: limit.resetsAt }] : [];
  const matched = windows.findIndex((entry) => entry.window === limit.window && (!limit.meter || entry.meter === limit.meter));
  const deciding = matched >= 0 ? matched : 0;
  return windows.map((entry, index) => {
    const refused = limit.blocked && index === deciding;
    const tone = refused ? "out" : usageTone({ usedPercent: entry.usedPercent, blocked: false });
    const meter = "meter" in entry ? entry.meter : undefined;
    return { window: entry.window, left: tone === "out" ? 0 : Math.max(0, 100 - Math.round(entry.usedPercent)), resetsAt: refused ? limit.resetsAt : entry.resetsAt, tone, ...(meter ? { meter } : {}) };
  });
}

export type LeftTone = "plenty" | "some" | "low" | "out";

/** How a share left reads on the gauges and the model button's outline: low from 30% down, out from 10% down. */
export const leftTone = (left: number): LeftTone => (left <= 10 ? "out" : left <= 30 ? "low" : left < 70 ? "some" : "plenty");

const DAY_MS = 24 * 60 * 60_000;

/** The weekly gauge's lit blocks of seven: whole days until the reset, or the share left when no reset is known. */
export function weekBlocks(row: Pick<UsageRow, "left" | "resetsAt">, now = Date.now()): number {
  const lit = row.resetsAt === null ? Math.round((row.left * 7) / 100) : Math.ceil((row.resetsAt - now) / DAY_MS);
  return Math.max(0, Math.min(7, lit));
}

/** "5-hour", or "Gemini 5-hour" when the windows measure one allowance of the engine's (EngineLimit.meter). */
export function windowLabel(window: LimitWindowName, meter?: string): string {
  if (meter && window !== "other") return t(window === "5-hour" ? "limits.meterFiveHour" : "limits.meterWeekly", { meter });
  return window === "5-hour" ? t("planUsage.fiveHour") : window === "weekly" ? t("planUsage.weekly") : t("usage.title");
}

export interface ResetMarker { engine: string; name: string; at: number }

/** The calendar's markers: each engine's next known reset inside the range. */
export function resetMarkers(engines: readonly EngineLimit[], from: number, to: number, now = Date.now()): ResetMarker[] {
  return engines.flatMap((limit) => timesEngineReset(limit) && limit.resetsAt !== null && limit.resetsAt >= Math.max(from, now) && limit.resetsAt < to
    ? [{ engine: limit.engine, name: limit.name, at: limit.resetsAt }] : []);
}

/** Schedules whose next run comes before `engine`'s reset, on a bot that works on that engine: "Move to after reset". */
export function dueBeforeReset(routines: readonly Routine[], botEngine: (botId: string) => string | undefined, limit: EngineLimit, now = Date.now()): Routine[] {
  if (limit.resetsAt === null || limit.resetsAt <= now) return [];
  return routines.filter((routine) => routine.enabled && routine.schedule.type !== "limit_reset" && routine.nextRunAt !== null &&
    routine.nextRunAt < limit.resetsAt! + AFTER_RESET_MS && botEngine(routine.botId) === limit.engine);
}

/** "When your Claude limit resets", or "Each time your Claude limit resets". */
export function limitResetWhen(schedule: Pick<LimitResetSchedule, "engine" | "repeat">): string {
  return t(schedule.repeat === "every_reset" ? "automations.when.everyLimitReset" : "automations.when.limitReset", { engine: engineName(schedule.engine) });
}
