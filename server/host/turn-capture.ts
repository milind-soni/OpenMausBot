import { allowTurnCapture, createFeedbackChecks } from "../chat-feedback.ts";
import { ownersWords } from "../message-origin.ts";
import type { CaptureTurn, RoomLine } from "../memory-capture.ts";
import { upkeepEnabled } from "../memory-upkeep.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";
import { extractTurnImages } from "../turn-images.ts";

interface TurnCaptureDeps {
  ownerSent: Parameters<typeof ownersWords>[1];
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
    if (!asked || !ownersWords(asked, ownerSent) || asked.peerAsk || asked.skipMemoryCapture || path[replyAt]?.skipMemoryCapture) return null;
    return {
      person: extractTurnImages(asked.text ?? "").text,
      bot: path[replyAt]!.text ?? "",
      owner: !asked.sender, asker: asked.sender?.id,
      turnId,
    };
  }

  const ROOM_CAPTURE_LINES = 12;

  /** A bot's memory reaches every chat it has, so a room fewer people can see never feeds it. */
  function roomCaptureAllowed(room: GroupRecord, bot: BotRecord | null | undefined): bot is BotRecord {
    if (!bot || !roomEnabled() || room.dm) return false;
    return room.memberIds.includes(bot.id) && upkeepEnabled(bot) && roomFeedsBot(room, bot);
  }

  function captureRoomTurnFor(threadId: string, botId: string, turnId: string): CaptureTurn | null {
    const path = store.activePath(threadId);
    const replyAt = path.findLastIndex((message) => message.role === "bot" && message.kind === "text" && message.turnId === turnId && message.from?.botId === botId);
    if (replyAt < 0 || path[replyAt]?.skipMemoryCapture) return null;
    const lastSpoke = path.slice(0, replyAt).findLastIndex((message) => message.role === "bot" && message.kind === "text" && message.from?.botId === botId);
    const lines: RoomLine[] = [], people = new Set<string | undefined>();
    for (const message of path.slice(lastSpoke + 1, replyAt)) {
      if (message.skipMemoryCapture || message.kind !== "text" || !message.text?.trim()) continue;
      if (message.role === "user") {
        if (message.peerAsk || message.aside || !ownersWords(message, ownerSent)) continue;
        const text = extractTurnImages(message.text).text; people.add(message.sender?.id);
        lines.push(message.sender ? { by: "other", name: message.sender.name, text } : { by: "person", name: "Person", text });
      } else if (message.role === "bot" && message.from && message.from.botId !== botId && !message.webhookPost) {
        lines.push({ by: "peer", name: message.from.name, text: message.text });
      }
    }
    const read = lines.slice(-ROOM_CAPTURE_LINES);
    if (!read.some((line) => line.by !== "peer")) return null;
    return {
      person: read.filter((line) => line.by === "person").map((line) => line.text).join("\n"),
      bot: path[replyAt]!.text ?? "",
      owner: !read.some((line) => line.by === "other"), asker: people.size === 1 ? [...people][0] : undefined,
      turnId,
      room: read,
    };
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
