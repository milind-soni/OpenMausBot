import type { DesktopNotificationAnswer } from "../../electron/desktop-notifications.mjs";
import type { Action } from "@/state/store";

/** The card's own answer for a tap on a banner's Allow or Deny: the same request through the same route, with the same
 * words a Deny on the card sends. `openCard` runs when the answer did not land, or the request had already closed, so the
 * person sees the card as it now stands. Null for anything that is not a well-formed tap. */
export function notificationAnswerAction(answer: DesktopNotificationAnswer | null | undefined, openCard: () => void): Action | null {
  if (!answer || typeof answer.threadId !== "string" || typeof answer.requestId !== "string") return null;
  if (answer.behavior !== "allow" && answer.behavior !== "deny") return null;
  return {
    type: "decideRequest",
    threadId: answer.threadId,
    requestId: answer.requestId,
    behavior: answer.behavior,
    message: answer.behavior === "deny" ? "Denied by the user." : undefined,
    onError: openCard,
    onAnswered: (outcome) => { if (outcome === "unavailable") openCard(); },
  };
}
