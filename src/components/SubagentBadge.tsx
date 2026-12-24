import type { Message } from "@/state/store";
import { useTurnLive } from "@/state/turn-status";
import { SubagentMark } from "./SubagentActivity";

export function SubagentBadge({ messages, threadId }: { messages: readonly Message[]; threadId: string }) {
  const live = useTurnLive(threadId);
  const latestTurn = messages.findLast((message) => message.kind === "subagent")?.turnId;
  const turnId = live.turnId ?? latestTurn;
  const agents = messages.filter((message) => message.kind === "subagent" && message.turnId === turnId).map((message) => message.subagent!);
  return <SubagentMark agents={agents} />;
}
