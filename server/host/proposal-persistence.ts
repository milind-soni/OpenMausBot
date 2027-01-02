import type { Store } from "../store.ts";

export function checkProposalPersistence(
  store: Pick<Store, "bot" | "activePath">,
  connectorThread: (botId: string, threadId: string) => unknown,
  fullAccessForSource: (botId: string, threadId: string) => boolean,
  botId: string,
  threadId: string,
  opensCard: boolean,
  kind: "proposal" | "skill",
) {
  if (!store.bot(botId)) {
    return { ok: false as const, status: 403, error: "unknown sender" };
  }
  if (!connectorThread(botId, threadId)) {
    return { ok: false as const, status: 403, error: "source conversation does not belong to sender" };
  }
  if (!opensCard || fullAccessForSource(botId, threadId)) return { ok: true as const };
  const openRequests = store.activePath(threadId).filter(({ card }) => {
    if (!card || card.answered || card.dismissed) return false;
    if (kind === "skill") return card.skillRequest?.botId === botId || card.skillBatch?.botId === botId;
    return !card.expired && (
      card.routineRequest?.botId === botId || card.profileRequest?.botId === botId ||
      card.modelRequest?.botId === botId || card.teamSetupRequest?.botId === botId
    );
  }).length;
  if (openRequests < 8) return { ok: true as const };
  const error = kind === "skill"
    ? "confirm or cancel an existing learned-skill card first"
    : "confirm or cancel an existing proposal first";
  return { ok: false as const, status: 429, error };
}
