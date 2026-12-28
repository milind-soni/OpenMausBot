import type { Message } from "@/state/store";
import type { LiveStatus } from "@/state/turn-status";
import { t } from "./i18n";

const ACTIVITY = {
  thinking: ["thinking", "chat.activity.thinking"],
  connecting: ["loading", "chat.activity.connecting"],
  summarizing: ["thinking", "chat.activity.summarizing"],
  reply: ["writing", "chat.activity.reply"],
  command: ["working", "chat.activity.runCommand"],
  search: ["searching", "chat.activity.searching"],
  web: ["searching", "chat.activity.searchWeb"],
  fetch: ["searching", "chat.activity.readPage"],
  read: ["searching", "chat.activity.readFile"],
  write: ["writing", "chat.activity.writeFile"],
  edit: ["writing", "chat.activity.editFile"],
  tool: ["working", "chat.activity.working"],
} as const;

export function turnMilestones(messages: readonly Message[], turnId: string | undefined, status: LiveStatus | null, last?: Message) {
  const seen = new Set<string>();
  let done = 0;
  let failed = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user" && message.kind === "text" && !message.steered) break;
    if (turnId && message.turnId && message.turnId !== turnId) continue;
    const tool = message.tool;
    if (message.kind !== "activity" || message.comm || tool?.rescue || !tool?.itemId || seen.has(tool.itemId)) continue;
    seen.add(tool.itemId);
    if (tool.ok === true) done++;
    if (tool.ok === false) failed++;
  }
  const tool = last?.kind === "activity" && last.tool?.ok === undefined ? last.tool : undefined;
  const [face, key] = ACTIVITY[status?.activity ?? tool?.step?.activity ?? (tool ? "tool" : "thinking")];
  const counts = [
    done ? done === 1 ? t("chat.now.oneDone") : t("chat.now.manyDone", { count: done }) : null,
    failed ? t("chat.now.failedCount", { count: failed }) : null,
  ].filter(Boolean);
  return { face, summary: counts.join(" · "), speech: [...counts, t(key)].join(". ") };
}
