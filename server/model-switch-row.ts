import type { RanOn, WireMessage } from "../shared/wire.ts";

type Reply = Pick<WireMessage, "id" | "role" | "kind" | "ranOn">;

export function modelSwitchFor(path: () => readonly Reply[], id: string, selection?: RanOn, routed?: string, instanceId?: string): Pick<WireMessage, "ranOn" | "modelSwitch"> {
  if (!selection) return {};
  const ranOn = { instanceId: instanceId ?? selection.instanceId, model: routed ?? selection.model };
  const messages = path();
  const end = messages.findLastIndex(message => message.id === id);
  if (end < 0) return {};
  for (let i = end - 1; i >= 0; i--) {
    const previous = messages[i]!;
    if (previous.role !== "bot" || previous.kind !== "text" || !previous.ranOn) continue;
    const from = previous.ranOn;
    if (from.instanceId === ranOn.instanceId && from.model === ranOn.model) break;
    return { ranOn, modelSwitch: { from, to: ranOn } };
  }
  return { ranOn };
}
