import type { RuntimeEvent } from "../contracts.ts";
import type { ParkedTurnAttachment } from "./turn-attachments.ts";

export type ChiefReview = { rootId: string; generation: string; text: string };
type Decision = { accepted: boolean; holdFiles: boolean };

/** Holds private Chief review output until the coordinating turn has a decision. */
export function createChiefReviews(discard: (path: string) => void) {
  const reviews = new Map<string, ChiefReview>();
  const held = new Map<string, ParkedTurnAttachment[]>();
  const decisions = new WeakMap<RuntimeEvent, Decision>();
  return {
    start(threadId: string, generation: string, rootId?: string) {
      if (rootId === undefined) reviews.delete(threadId);
      else reviews.set(threadId, { rootId, generation, text: "" });
    },
    active(threadId: string, generation: string | undefined) {
      const review = reviews.get(threadId);
      return review?.generation === generation ? review : undefined;
    },
    end(threadId: string) {
      reviews.delete(threadId);
    },
    buffer(review: ChiefReview, event: RuntimeEvent): boolean {
      if (event.type === "item.completed" && event.itemType === "assistant_text") {
        if (event.text.trim()) review.text = event.text;
        return true;
      }
      return event.type === "content.delta" && event.streamKind === "assistant_text";
    },
    decision(event: RuntimeEvent, decide: () => Decision): Decision {
      const decision = decisions.get(event) ?? decide();
      decisions.set(event, decision);
      return decision;
    },
    releaseFiles(rootId: string, files: ParkedTurnAttachment[], decision?: Decision): boolean {
      files.unshift(...(held.get(rootId) ?? []));
      held.delete(rootId);
      if (decision?.holdFiles) {
        if (files.length) held.set(rootId, files);
        return false;
      }
      if (decision?.accepted) return true;
      for (const file of files) discard(file.path);
      return false;
    },
    discardFiles(rootId: string) {
      for (const file of held.get(rootId) ?? []) discard(file.path);
      held.delete(rootId);
    },
    files: () => held.values(),
  };
}
