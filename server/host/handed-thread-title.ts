import type { BotRecord, Store } from "../store.ts";
import type { AutomaticTitle, ThreadTitleGate } from "./thread-titles.ts";
import { titleFromMessage, UNTITLED_TASK } from "../thread-title.ts";

export function createHandedThreadTitle(deps: {
  store: Pick<Store, "projectBotForTask" | "taskByThread" | "retitleTask">;
  gate: (bot: BotRecord) => ThreadTitleGate;
  start: (threadId: string, attempt: AutomaticTitle) => void;
}): (botId: string, threadId: string, brief: string, prefix: string) => void {
  return (botId, threadId, brief, prefix) => {
    const task = () => deps.store.taskByThread(botId, threadId);
    const machineTitle = task()?.title;
    if (!machineTitle || !brief.trim()) return;
    // When no title model can run (local server, no helper model, over limit),
    // name the thread from the first line of the request right away so it does
    // not stay `@Sender · work` forever.
    const resolveGate = (): ThreadTitleGate => {
      const bot = deps.store.projectBotForTask(botId, threadId);
      return bot ? deps.gate(bot) : { ok: false, refusal: "The thread is unavailable." };
    };
    if (!resolveGate().ok) {
      const fallback = titleFromMessage(brief);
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
