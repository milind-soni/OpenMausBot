import type { AppState, Message } from "@/state/store";
import { cloudPopupRest, withCloudPopupHere } from "./cloud-popup";
import { MISSED_RUNS_NOTICE, needsThisComputer } from "./missed-runs";
import { noticeSeen } from "./notices";
import type { OnboardingStatus } from "./onboarding";

export type CloudSuggestion = { kind: "chat_result"; botId: string; routineId: string } | { kind: "phone_paired" };
export const suggestionNotice = (kind: CloudSuggestion["kind"]) => "cloud-suggestion-" + kind;

export function canSuggest(record: OnboardingStatus | undefined, kind: CloudSuggestion["kind"], now: number) {
  if (!record || noticeSeen(record, suggestionNotice(kind)) || noticeSeen(record, MISSED_RUNS_NOTICE)) return false;
  const rest = cloudPopupRest({ record: withCloudPopupHere(record), now, since: null }, "none");
  return rest !== "off" && rest !== "shown";
}

export function resultRunId(message: Message): string | undefined {
  const line = message.automation;
  if (line) {
    if (message.role !== "bot" || message.kind !== "text" || line.trigger !== "schedule" ||
        line.failed || line.partial || line.needsYou || line.recovered || line.copyOf) return;
    return line.runId;
  }
  if (message.kind === "routine.run" && message.routineRun?.status === "completed") return message.routineRun.runId;
}

export function movableRoutine(state: Pick<AppState, "bots" | "routines">, botId: string, routineId: string) {
  const bot = state.bots.find(b => b.id === botId);
  const routine = state.routines.find(r => r.id === routineId);
  if (!bot || bot.defaultBot || bot.movedTo || bot.busy || !routine || !routine.enabled || !routine.nextRunAt ||
      routine.botId !== botId || routine.target !== "bot" || routine.botIds && routine.botIds.length > 1 ||
      routine.readOnly || routine.mayChange === false || routine.useLentComputer || routine.attachments?.length ||
      !["daily", "interval", "cron"].includes(routine.schedule.type) ||
      needsThisComputer({ routineId, botId, target: routine.target, runOn: routine.runOn }, [routine], [bot])) return;
  return bot;
}

export function completedRoutine(state: Pick<AppState, "bots" | "routines" | "routineRuns">, botId: string, runId: string, now: number) {
  const run = state.routineRuns.find(r => r.id === runId);
  if (!run || run.botId !== botId || run.target !== "bot" || run.status !== "completed" || run.manual ||
      run.triggerSource !== "schedule" || run.eventSource || run.webhookId || run.useLentComputer || !run.finishedAt ||
      run.finishedAt > now || now - run.finishedAt > 24 * 60 * 60_000) return;
  if (movableRoutine(state, botId, run.routineId)) return run.routineId;
}
