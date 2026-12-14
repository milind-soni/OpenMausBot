import { offersSignIn } from "@/components/EngineSetup";
import { t } from "@/lib/i18n";
import { plainErrorLine } from "@/lib/plain-error";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import { failedTurnCause } from "../../shared/failed-turn";
import { toolStepLabel } from "@/lib/tool-step-label";
import { activityText, isNoticeCode } from "@/lib/activity-text";
import { isClientCancellation, isStoppedTurnName } from "../../shared/client-cancel";
import { codexUsageLimitReached } from "../../shared/codex-usage-limit";

export const STATUS_MARKER = /^(?:recovery|notice):\s*/;

export { failedTurnCause };

type ActivityTool = NonNullable<Message["tool"]>;

export function engineSignedOut(engine: InstanceInfo | undefined): boolean {
  return Boolean(engine?.snapshot) && offersSignIn(engine);
}

export function signedOutEngine(tool: ActivityTool, engine: InstanceInfo | undefined): InstanceInfo | undefined {
  return tool.setup && !tool.claudeUpdate && engineSignedOut(engine) ? engine : undefined;
}

export function claudeUpdateTarget(engine: InstanceInfo | undefined): InstanceInfo | undefined {
  return engine?.driverKind === "claudeAgent" && !engine.readOnly ? engine : undefined;
}

const USAGE_LIMIT_NOTICE = /^chat\.notice\.(?:usageLimit\w*|claudeLimit\w*|acpQuietUsageLimit)$/;
/** The server's own limit sentences that carry no code: Cline's ClinePass wording, and a turn held at its start. */
const USAGE_LIMIT_WORDS = /\busage limit is used up\b|^Your ClinePass allowance has run out\b|\bis at its usage limit\.$/;

/** A turn an AI's usage limit stopped: waiting or another AI gets past it, so it is no alarm. */
export function usageLimitRow(tool: ActivityTool): boolean {
  const cause = failedTurnCause(tool.name) ?? "";
  return typeof tool.limitResetsAt === "number" || USAGE_LIMIT_NOTICE.test(tool.nameCode ?? "") || codexUsageLimitReached(cause) || USAGE_LIMIT_WORDS.test(cause);
}

export function botEngine(bot: Bot | undefined, instances: InstanceInfo[]): InstanceInfo | undefined {
  return bot && instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
}

export function failedTurnNotice(tool: ActivityTool): { cause: string; notice: string | null } {
  const cause = failedTurnCause(tool.name) ?? tool.name;
  return { cause, notice: isNoticeCode(tool.nameCode) ? activityText(tool, cause) : null };
}

export function failedTurnText(tool: ActivityTool, cause: string): string {
  return isNoticeCode(tool.nameCode) ? activityText(tool, cause) : plainErrorLine(cause) ?? cause;
}

export function activityPreview(tool: ActivityTool, engine: InstanceInfo | undefined, dataResult?: Message["dataResult"], advanced = false): string {
  if (dataResult) return dataResult.title;
  if (isStoppedTurnName(tool.name)) return t("chat.turnStopped");
  const cause = failedTurnCause(tool.name);
  if (cause !== null && isClientCancellation(cause)) return t("chat.turnStopped");
  if (cause !== null && tool.partial) return t("chat.error.partialPreview");
  if (cause === null && isNoticeCode(tool.nameCode)) return activityText(tool, tool.name.replace(STATUS_MARKER, ""));
  if (cause === null) return advanced ? tool.name : STATUS_MARKER.test(tool.name) ? tool.name.replace(STATUS_MARKER, "") : toolStepLabel(tool);
  const signedOut = signedOutEngine(tool, engine);
  return signedOut ? t("sidebar.preview.signedOut", { name: signedOut.displayName }) : failedTurnText(tool, cause);
}
