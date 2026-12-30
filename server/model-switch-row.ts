import type { RanOn, WireMessage } from "../shared/wire.ts";
import type { SessionTurnModel } from "./usage-ledger.ts";

type Reply = Pick<WireMessage, "id" | "role" | "kind" | "ranOn">;

export function turnRanOn(turn: { sentTo?: RanOn; endedOn?: string; session?: SessionTurnModel; quickModel?: string }): RanOn | undefined {
  if (!turn.sentTo || turn.quickModel) return undefined;
  const instanceId = turn.endedOn ?? turn.sentTo.instanceId;
  return { instanceId, model: turn.session?.instanceId === instanceId ? turn.session.model : turn.sentTo.model };
}

export function modelSwitchFor(path: () => readonly Reply[], replyId: string, ranOn: RanOn | undefined): Pick<WireMessage, "ranOn" | "modelSwitch"> {
  if (!ranOn) return {};
  const messages = path();
  const at = messages.findLastIndex((message) => message.id === replyId);
  if (at < 0) return {};
  const from = messages.slice(0, at).findLast((message) => message.role === "bot" && message.kind === "text" && message.ranOn)?.ranOn;
  if (!from || (from.instanceId === ranOn.instanceId && from.model === ranOn.model)) return { ranOn };
  return { ranOn, modelSwitch: { from, to: ranOn } };
}
