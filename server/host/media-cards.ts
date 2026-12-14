import { reduceMediaCard, type MediaCardAsk, type MediaCardFile, type MediaCardMade } from "../../shared/media-card.ts";
import type { Message, Store } from "../store.ts";

export type MediaCardSpeaker = Message["from"];

/** The card of one media call that is running. Only the first of `done` and `failed` changes it. */
export interface OpenMediaCard {
  heldForReview?: true;
  /** `file`: the stored copy the chat draws, when there is one. */
  done(made: Omit<MediaCardMade, "attachments">, file?: MediaCardFile): void;
  failed(reason: string): void;
}

export interface MediaCards {
  /** Writes the card's line where the call was made. Like an attach_file line it is never the turn's reply. */
  open(turn: { threadId: string; turnId: string; from?: MediaCardSpeaker }, ask: MediaCardAsk): OpenMediaCard;
  /** Images the turn's cards show in the chat, working files aside. */
  shownImages(threadId: string, turnId: string): number;
  /** A card of this turn already shows the file saved at `source`. */
  shows(threadId: string, turnId: string | undefined, source: string | undefined): boolean;
}

export function createMediaCards(store: Pick<Store, "appendMessage" | "patchMessage" | "activePath">): MediaCards {
  const shown = (threadId: string, turnId: string) => store.activePath(threadId)
    .flatMap((message) => message.sentInTurn === turnId && message.media?.status === "done" ? message.attachments ?? [] : []);
  return {
    open({ threadId, turnId, from }, ask) {
      let card = reduceMediaCard(undefined, { type: "started", ask })!;
      const line = store.appendMessage(threadId, { role: "bot", kind: "text", text: "", media: card, sentInTurn: turnId, ...(from ? { from } : {}) });
      const settle = (event: Parameters<typeof reduceMediaCard>[1], shown?: MediaCardFile) => {
        const next = reduceMediaCard(card, event)!;
        if (next === card) return;
        card = next;
        store.patchMessage(threadId, line.id, { media: card, ...(shown ? { attachments: [shown] } : {}) });
      };
      return {
        done: (made, file) => ask.savedAs === undefined
          ? settle({ type: "finished", made }, file)
          : settle({ type: "finished", made: { ...made, ...(file ? { attachments: [file] } : {}) } }),
        failed: (reason) => settle({ type: "failed", reason }),
      };
    },
    shownImages: (threadId, turnId) => shown(threadId, turnId).filter((file) => file.kind === "image").length,
    shows: (threadId, turnId, source) => Boolean(turnId && source) && shown(threadId, turnId!).some((file) => file.kind !== "audio" && file.source === source),
  };
}
