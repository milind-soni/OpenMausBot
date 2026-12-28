import type { RuntimeEvent } from "../contracts.ts";
import type { HandoffView } from "../coordinator.ts";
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

export function unclaimedReviewCards<Card extends { id: string }>(node: HandoffView, cards: Card[], active: () => HandoffView[]): Card[] {
  return cards.filter(card => !active().some(other => other.id !== node.id && other.threadId === node.threadId && other.status === "waiting" && other.cards?.includes(card.id)));
}

export function decideReviewVisibility(
  event: Extract<RuntimeEvent, { type: "turn.completed" }>, root: HandoffView | undefined,
  stopped: () => boolean, verified: (botId: string, threadId: string) => void, continuation: (root: HandoffView) => boolean,
): Decision {
  const byPerson = stopped();
  if (event.ok && root && !root.groupId) verified(root.botId, root.threadId);
  const continues = Boolean(root && !byPerson && continuation(root));
  return { accepted: Boolean(root && !byPerson && !continues && !root.reviewDeferred && event.ok && event.stopReason !== "interrupted"),
    holdFiles: continues && !root?.reviewDeferred };
}

export function isPrivateChiefResult(child: HandoffView, parent: HandoffView, isChief: () => boolean): boolean {
  const endedWithoutAnswer = parent.status === "failed" || parent.status === "cancelled";
  return !endedWithoutAnswer && child.independent === true && child.reply === "resume" && child.mode === "work"
    && !parent.groupId && !parent.parentId && parent.origin?.kind === "user" && isChief();
}

export function parkChiefFile(parked: Map<string, ParkedTurnAttachment[]>, key: string, file: ParkedTurnAttachment): void {
  parked.set(key, [...parked.get(key) ?? [], file]);
}

export function visibleFinishedReply(ok: boolean, review: ChiefReview | undefined, decide: (review: ChiefReview) => Decision, ordinary: () => string | undefined): string | undefined {
  if (review) {
    const decision = decide(review);
    return ok && decision.accepted ? review.text : undefined;
  }
  return ok ? ordinary() : undefined;
}
