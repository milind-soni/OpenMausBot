export type MediaCardTool = "generate_image" | "edit_image" | "generate_video";

/** What a bot asked a media tool for, as the card shows it while the file is being made. */
export interface MediaCardAsk {
  tool: MediaCardTool;
  /** The start of the bot's prompt. */
  prompt: string;
  /** Width to height as asked, "16:9". */
  aspect?: string;
  /** A clip's length as asked. */
  seconds?: number;
  /** The path the bot passed as `save_as`: a working file of a bigger production, which a client draws small. */
  savedAs?: string;
}

/** The stored copy of a made file, in the shape of a message attachment. */
export type MediaCardFile =
  | { kind: "image"; path: string; mime: string; name?: string; source?: string }
  | { kind: "file"; path: string; mime: string; name: string; source?: string };

export interface MediaCardMade {
  model: string;
  /** A working file's stored copy, at most one. It is kept here, away from the message's own attachments, so a client
   * that does not know `media` draws nothing for it. The file of a card without `savedAs` is the message's attachment. */
  attachments?: MediaCardFile[];
  width?: number;
  height?: number;
  /** A clip's real length, "720p" and what it cost in dollars (`usdEstimated`: the provider did not say, so its price list did). */
  seconds?: number;
  resolution?: string;
  usd?: number;
  usdEstimated?: true;
  savedAs?: string;
}

/** One image or clip a bot made with a media tool, on the message that shows it (WireMessage.media). The message is
 * written when the call starts and changed once, when the file is made or the call fails. */
export type MediaCard = MediaCardAsk & (
  | { status: "making" }
  | ({ status: "done" } & MediaCardMade)
  /** `reason`: one sentence saying why nothing was made. */
  | { status: "failed"; reason: string }
);

export type MediaCardEvent =
  | { type: "started"; ask: MediaCardAsk }
  | { type: "finished"; made: MediaCardMade }
  | { type: "failed"; reason: string };

export const MEDIA_PROMPT_SHOWN_CHARS = 400;

/** A card starts once and ends once: an event that does not fit the card's state leaves it as it was. */
export function reduceMediaCard(card: MediaCard | undefined, event: MediaCardEvent): MediaCard | undefined {
  if (event.type === "started") {
    return card ?? { ...event.ask, prompt: event.ask.prompt.slice(0, MEDIA_PROMPT_SHOWN_CHARS), status: "making" };
  }
  if (card?.status !== "making") return card;
  const { status: _making, ...ask } = card;
  return event.type === "finished" ? { ...ask, ...event.made, status: "done" } : { ...ask, status: "failed", reason: event.reason };
}
