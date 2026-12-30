// What a room turn gives capture: the lines said since the bot last spoke there, each the owner's, another person's or a peer bot's.
import type { ResolvedSender } from "../../shared/wire.ts";
import type { CaptureTurn, RoomLine } from "../memory-capture.ts";
import type { Message } from "../store.ts";
import { ownersWords } from "../message-origin.ts";
import { extractTurnImages } from "../turn-images.ts";

const ROOM_CAPTURE_LINES = 12;

export function roomCaptureTurn(path: readonly Message[], botId: string, turnId: string, ownerSent: (sender: ResolvedSender | undefined) => boolean): CaptureTurn | null {
  const replyAt = path.findLastIndex((message) => message.role === "bot" && message.kind === "text" && message.turnId === turnId && message.from?.botId === botId);
  if (replyAt < 0 || path[replyAt]?.skipMemoryCapture) return null;
  const lastSpoke = path.slice(0, replyAt).findLastIndex((message) => message.role === "bot" && message.kind === "text" && message.from?.botId === botId);
  const lines: RoomLine[] = [], people = new Set<string | undefined>();
  for (const message of path.slice(lastSpoke + 1, replyAt)) {
    if (message.skipMemoryCapture || message.kind !== "text" || !message.text?.trim()) continue;
    if (message.role === "user") {
      if (message.peerAsk || message.aside || message.relayed || message.automated || message.via === "api" || !ownersWords(message, ownerSent)) continue;
      const text = extractTurnImages(message.text).text;
      people.add(message.sender?.id);
      lines.push(ownerSent(message.sender) ? { by: "person", name: "Person", text } : { by: "other", name: message.sender?.name ?? "Someone", text });
    } else if (message.role === "bot" && message.from && message.from.botId !== botId && !message.webhookPost) {
      lines.push({ by: "peer", name: message.from.name, text: message.text });
    }
  }
  const read = lines.slice(-ROOM_CAPTURE_LINES);
  if (!read.some((line) => line.by !== "peer")) return null;
  return {
    person: read.filter((line) => line.by === "person").map((line) => line.text).join("\n"),
    bot: path[replyAt]!.text ?? "",
    owner: !read.some((line) => line.by === "other"),
    asker: people.size === 1 ? [...people][0] : undefined,
    turnId,
    room: read,
  };
}
