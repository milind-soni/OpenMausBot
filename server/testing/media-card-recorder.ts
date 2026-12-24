import { reduceMediaCard, type MediaCard, type MediaCardEvent, type MediaCardFile } from "../../shared/media-card.ts";
import type { MediaCards } from "../host/media-cards.ts";

/** The cards a route under test opened, in order, each as it stands now. */
export function recordMediaCards() {
  const entries: Array<{ turnId: string; card: MediaCard; file?: MediaCardFile }> = [];
  const open: MediaCards["open"] = ({ turnId }, ask) => {
    const entry: (typeof entries)[number] = { turnId, card: reduceMediaCard(undefined, { type: "started", ask })! };
    entries.push(entry);
    const settle = (event: MediaCardEvent) => { entry.card = reduceMediaCard(entry.card, event)!; };
    return { done: (made, file) => { settle({ type: "finished", made }); entry.file = file; }, failed: (reason) => settle({ type: "failed", reason }) };
  };
  return {
    open,
    cards: () => entries.map((entry) => entry.card),
    /** The stored copy each card was given, in the cards' order. */
    files: () => entries.map((entry) => entry.file),
    /** The made files the chat shows at full size, working files aside. */
    shown: (turnId?: string) => entries.filter((entry) => (!turnId || entry.turnId === turnId) && entry.card.status === "done" && !entry.card.savedAs).map((entry) => entry.card),
  };
}
