import { redactSecretsInText } from "../redact.ts";
import type { BotRecord, Store } from "../store.ts";
import { titleFromMessage, UNTITLED_TASK } from "../thread-title.ts";
import type { AutomaticTitle, ThreadTitleGate } from "./thread-titles.ts";

export function createHandedThreadTitle(deps: {
  store: Pick<Store, "projectBotForTask" | "taskByThread" | "retitleTask">;
  gate: (bot: BotRecord) => ThreadTitleGate;
  start: (threadId: string, attempt: AutomaticTitle) => void;
}): (botId: string, threadId: string, brief: string, prefix: string) => void {
  return (botId, threadId, brief, prefix) => {
    const task = () => deps.store.taskByThread(botId, threadId);
    const machineTitle = task()?.title;
    if (!machineTitle || !brief.trim()) return;
    const resolveGate = (): ThreadTitleGate => {
      const bot = deps.store.projectBotForTask(botId, threadId);
      return bot ? deps.gate(bot) : { ok: false, refusal: "The thread is unavailable." };
    };
    if (prefix && !resolveGate().ok) {
      const fallback = titleFromMessage(redactSecretsInText(brief));
      if (fallback !== UNTITLED_TASK) {
        deps.store.retitleTask(botId, threadId, machineTitle, `${prefix}${fallback}`);
      }
      return;
    }
    deps.start(threadId, {
      request: brief,
      stillCurrent: () => task()?.title === machineTitle && task()?.titleMode !== "manual",
      model: resolveGate,
      apply: (title) => { deps.store.retitleTask(botId, threadId, machineTitle, `${prefix}${title}`); },
    });
  };
}
