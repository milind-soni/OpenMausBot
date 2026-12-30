import type { SideJobs } from "../side-jobs.ts";
import { allowTurnCapture, createFeedbackChecks } from "../chat-feedback.ts";
import { ownersWords } from "../message-origin.ts";
import { roomCaptureTurn } from "./room-capture.ts";
import type { CaptureTurn } from "../memory-capture.ts";
import { upkeepEnabled } from "../memory-upkeep.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";
import { extractTurnImages } from "../turn-images.ts";

interface TurnCaptureDeps {
  ownerSent: Parameters<typeof roomCaptureTurn>[3];
  store: Pick<Store, "activePath" | "patchMessage">;
  writer: Parameters<typeof createFeedbackChecks>[0];
  roomEnabled(): boolean;
  roomFeedsBot(room: GroupRecord, bot: BotRecord): boolean;
}

export function createTurnCapture({ store, writer, roomEnabled, roomFeedsBot, ownerSent }: TurnCaptureDeps) {
  const feedbackCheck = createFeedbackChecks(writer);

  function captureTurnFor(threadId: string, turnId: string): CaptureTurn | null {
    const path = store.activePath(threadId);
    const replyAt = path.findLastIndex((message) => message.role === "bot" && message.kind === "text" && message.turnId === turnId);
    if (replyAt < 0) return null;
    const asked = path.slice(0, replyAt).findLast((message) => message.role === "user" && message.kind === "text");
    if (!asked || asked.automated || asked.relayed || asked.via === "api" || !ownersWords(asked, ownerSent) || asked.peerAsk || asked.skipMemoryCapture || path[replyAt]?.skipMemoryCapture) return null;
    return {
      person: extractTurnImages(asked.text ?? "").text,
      bot: path[replyAt]!.text ?? "",
      owner: ownerSent(asked.sender), asker: asked.sender?.id,
      turnId,
    };
  }

  /** A bot's memory reaches every chat it has, so a room fewer people can see never feeds it. */
  function roomCaptureAllowed(room: GroupRecord, bot: BotRecord | null | undefined): bot is BotRecord {
    if (!bot || !roomEnabled() || room.dm) return false;
    return room.memberIds.includes(bot.id) && upkeepEnabled(bot) && roomFeedsBot(room, bot);
  }

  function captureRoomTurnFor(threadId: string, botId: string, turnId: string): CaptureTurn | null {
    return roomCaptureTurn(store.activePath(threadId), botId, turnId, ownerSent);
  }

  async function canLearnFromTurn(botId: string, threadId: string, turnId: string) {
    const messages = store.activePath(threadId);
    const index = messages.findLastIndex(m => m.role === "bot" && m.kind === "text" && m.turnId === turnId && (!m.from || m.from.botId === botId));
    if (index < 0) return false;
    const reply = messages[index]!;
    const line = messages.slice(0, index).findLast(m => m.role === "user" && m.kind === "text");
    if (!line || line.skipMemoryCapture || reply.skipMemoryCapture) return false;
    const check = feedbackCheck(botId, threadId, messages, line, reply.text);
    if (!check) return true;
    // Explicit saves use the reviewed preference. A later memory sweep must not
    // relearn the raw correction after the person dismisses or undoes it.
    return allowTurnCapture(check, () => {
      store.patchMessage(threadId, line.id, { skipMemoryCapture: true });
      store.patchMessage(threadId, reply.id, { skipMemoryCapture: true });
    });
  }

  return { feedbackCheck, captureTurnFor, captureRoomTurnFor, roomCaptureAllowed, canLearnFromTurn };
}

export function feedbackWriter(
  botForThread: (botId: string, threadId: string) => BotRecord | null,
  memoryOn: (bot: BotRecord, threadId: string) => boolean,
  jobs: SideJobs,
  askedBy: (threadId: string) => string | undefined,
): TurnCaptureDeps["writer"] {
  return (botId, threadId) => {
    const bot = botForThread(botId, threadId);
    if (!bot || !memoryOn(bot, threadId)) return null;
    return jobs.text("chat-feedback", botId, { threadId, modelSelection: bot.modelSelection, askedBy: askedBy(threadId), ownOnly: true });
  };
}
