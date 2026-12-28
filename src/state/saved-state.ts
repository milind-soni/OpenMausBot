import { api, retryRequest } from "./api";
import { readOneBot } from "./bot-read";
import type { Action, BotAnnouncement, Group } from "./store";

export type SavedOwner = { botId: string } | { groupId: string };

export interface SavedSnapshot {
  bots: BotAnnouncement[];
  groups?: Array<Partial<Group> & { id: string }>;
}

export function savedStateAction(owner: SavedOwner, snapshot: SavedSnapshot): Extract<Action, { type: "botPatched" | "groupPatched" }> | undefined {
  if ("botId" in owner) {
    const bot = snapshot.bots.find((candidate) => candidate.id === owner.botId);
    if (!bot) return undefined;
    const { messages: _messages, ...settings } = bot;
    return { type: "botPatched", bot: settings };
  }
  const group = snapshot.groups?.find((candidate) => candidate.id === owner.groupId);
  if (!group) return undefined;
  const { messages: _messages, hasMore: _hasMore, ...settings } = group;
  return { type: "groupPatched", group: settings };
}

/** The newest read of each owner: an older one that is still asked again gives way to it. */
const reads = new Map<string, symbol>();

/** Reads what the server has of this bot or room, after a change to it that failed. On a lost connection the read fails
 * too, and the live frames that come after name only what did change: it is asked again until the server answers. */
export function readSavedState(owner: SavedOwner, show: (saved: NonNullable<ReturnType<typeof savedStateAction>>) => void): void {
  const id = "botId" in owner ? owner.botId : owner.groupId, read = Symbol();
  reads.set(id, read);
  const snapshot = async (): Promise<SavedSnapshot> => {
    if (!("botId" in owner)) return api<SavedSnapshot>("/api/bots?messages=0");
    const bot = await readOneBot(owner.botId, 0);
    return { bots: bot ? [bot] : [] };
  };
  retryRequest(() => reads.get(id) === read, async () => {
    const saved = savedStateAction(owner, await snapshot());
    if (saved && reads.get(id) === read) show(saved);
  });
}
