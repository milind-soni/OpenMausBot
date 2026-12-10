import type { RanOn } from "../shared/wire.ts";
import { noticeTool } from "./chat-notices.ts";
import type { Message } from "./store.ts";

export function modelSwitchRow(last: RanOn | undefined, next: RanOn, name: (ranOn: RanOn) => string): Omit<Message, "id" | "at"> | null {
  if (!last || (last.instanceId === next.instanceId && last.model === next.model)) return null;
  const tool = noticeTool("chat.notice.modelSwitch", { from: name(last), to: name(next) }, { ok: true });
  return { role: "bot", kind: "activity", modelSwitch: { from: last, to: next }, tool: { ...tool, name: `notice: ${tool.name}` } };
}
