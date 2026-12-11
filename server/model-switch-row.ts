import type { RanOn } from "../shared/wire.ts";
import { noticeTool } from "./chat-notices.ts";
import type { Message, Store } from "./store.ts";

export function modelSwitchRow(last: RanOn | undefined, next: RanOn, name: (ranOn: RanOn) => string): Omit<Message, "id" | "at"> | null {
  if (!last || (last.instanceId === next.instanceId && last.model === next.model)) return null;
  const tool = noticeTool("chat.notice.modelSwitch", { from: name(last), to: name(next) }, { ok: true });
  return { role: "bot", kind: "activity", modelSwitch: { from: last, to: next }, tool: { ...tool, name: `notice: ${tool.name}` } };
}

/** Writes the row before a turn that runs on another model than the thread's last one, and remembers what this turn runs on. */
export function noteModelSwitch(store: Pick<Store, "taskByThread" | "appendMessage" | "patchTask">, botId: string, threadId: string, next: RanOn, name: (ranOn: RanOn) => string): void {
  const last = store.taskByThread(botId, threadId)?.ranOn;
  const row = modelSwitchRow(last, next, name);
  if (row) store.appendMessage(threadId, row);
  if (row || !last) store.patchTask(botId, threadId, { ranOn: next });
}
