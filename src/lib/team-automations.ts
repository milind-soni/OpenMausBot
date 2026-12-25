import { appWhen } from "./app-automations";
import { automationStatus, capital, doesPhrase, isDue, latestRun, plainWhen, runAwaitingAnswer, runLine, sourcePhrase, statusWord, type Automation } from "./automations";
import { isBotHeld } from "./bot-pause";
import type { CalendarCall } from "./calendar-calls";
import { t } from "./i18n";
import { fromLocalDateAndTime, toLocalDateInput, toLocalTimeInput } from "./routine-calendar";
import { isRoutineProblemRun, type RoutineRun, type RoutineSchedule } from "./routines";
import { limitDay } from "./team-limit";
import type { ConfigStatus } from "@/state/store";

export const automationName = (automation: Pick<Automation, "name" | "instructions">): string => automation.name.trim() || capital(doesPhrase(automation.instructions));

/** When a schedule runs, short enough that a phone's row still shows the time. */
export const rowWhen = (schedule: RoutineSchedule): string => plainWhen(schedule, "short");

export function automationWhen(automation: Pick<Automation, "kind" | "name" | "schedule" | "appTrigger">): string {
  if (automation.appTrigger) return appWhen(automation.appTrigger);
  return automation.schedule ? rowWhen(automation.schedule) : t("teamAutomations.sends", { source: sourcePhrase(automation.name) });
}

type Holds = Pick<ConfigStatus, "heldBots" | "teamLimit"> | null | undefined;

/** What keeps an automation that is on from running: its paused bot, or the team's limit, whose end is then its new time. */
export function automationHold(automation: Pick<Automation, "enabled" | "schedule" | "nextRunAt">, bot: { id: string; name: string } | undefined, config: Holds): string | null {
  if (!automation.enabled) return null;
  if (bot && isBotHeld(config, bot.id)) return t(isDue(automation) ? "teamAutomations.waits" : "teamAutomations.botPaused", { bot: bot.name });
  const resetsAt = config?.teamLimit?.resetsAt;
  return automation.schedule?.type === "once" && automation.schedule.at === resetsAt ? t("server.limit.team", { when: t("server.limit.on", { date: limitDay(resetsAt) }) }) : null;
}

const UNDER_WAY: ReadonlySet<RoutineRun["status"]> = new Set(["queued", "running", "waiting"]);

/** The line under an automation: what is wrong first, else when it runs. `act`: the line is something to act on. */
export function automationLine(automation: Automation, bot: { id: string; name: string } | undefined, config: Holds): { line: string; act: boolean } {
  const status = automationStatus(automation), when = automationWhen(automation), last = latestRun(automation), newest = automation.runs[0];
  if (status.state === "needs-you") return { line: status.reason ?? statusWord(status), act: true };
  if (status.state === "done" && newest && UNDER_WAY.has(newest.status)) return { line: capital(runLine(newest).text), act: runAwaitingAnswer(automation.runs) !== undefined };
  if (status.state !== "working") return { line: statusWord(status), act: status.unfinished === true };
  if (last?.status === "running") return { line: `${capital(t("automations.runningNow"))} · ${when}`, act: false };
  const hold = automationHold(automation, bot, config);
  if (hold) return { line: hold, act: false };
  if (last?.status === "failed" || last?.status === "missed") return { line: `${t(last.status === "failed" ? "teamAutomations.failed" : "teamAutomations.missed")} · ${when}`, act: true };
  if (automation.runs.some((run) => isRoutineProblemRun(run) && !run.seenAt)) return { line: `${t("teamAutomations.someFailed")} · ${when}`, act: true };
  return { line: when, act: false };
}

export const callLine = (call: Pick<CalendarCall, "schedule">): string => `${t("teamAutomations.call")} · ${rowWhen(call.schedule)}`;

export type Repeat = "once" | "daily" | "weekdays" | "weekly" | "kept";
/** What the When fields hold. `kept`: a rhythm they can't show, which stays as it is until another is chosen. */
export interface WhenDraft { repeat: Repeat; date: string; day: number; time: string }

const WORKDAYS = "1,2,3,4,5";

export function whenDraft(schedule: RoutineSchedule | undefined, now = Date.now()): WhenDraft {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const fresh: WhenDraft = { repeat: "weekdays", date: toLocalDateInput(tomorrow.getTime()), day: 1, time: "09:00" };
  if (!schedule) return fresh;
  if (schedule.type === "once") return { ...fresh, repeat: "once", date: toLocalDateInput(schedule.at), time: toLocalTimeInput(schedule.at) };
  if (schedule.type !== "daily") return { ...fresh, repeat: "kept" };
  const days = schedule.weekdays;
  const repeat = days.length === 7 ? "daily" : days.join(",") === WORKDAYS ? "weekdays" : days.length === 1 ? "weekly" : "kept";
  return { ...fresh, repeat, day: days.length === 1 ? days[0]! : fresh.day, time: schedule.time };
}

/** The schedule the fields say; null while they say none that can still come. */
export function draftSchedule(draft: WhenDraft, kept: RoutineSchedule | undefined, now = Date.now()): RoutineSchedule | null {
  if (draft.repeat === "kept") return kept ?? null;
  if (!/^\d\d:\d\d$/.test(draft.time)) return null;
  if (draft.repeat === "once") {
    const at = fromLocalDateAndTime(draft.date, draft.time, kept?.type === "once" ? kept.at : undefined);
    return at > now ? { type: "once", at } : null;
  }
  return { type: "daily", time: draft.time, weekdays: draft.repeat === "daily" ? [0, 1, 2, 3, 4, 5, 6] : draft.repeat === "weekdays" ? [1, 2, 3, 4, 5] : [draft.day] };
}
