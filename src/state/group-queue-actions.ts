// Room queue actions that talk to the server, kept out of the store file: cancelling a queued room message
// and steering the queue head into the running room turn. The explicit Steer action forces an unnamed line
// into the running speaker even when it would otherwise wait for the room's lead. A steer that cannot be
// delivered stays queued and says why.
import { t } from "../lib/i18n";

import { api } from "./api";
import type { Action } from "./store";

type Send = {
  /** Straight into the reducer, past this module's own actions. */
  dispatch: (action: Action) => void;
  /** Back through the wrapped dispatch, for notices. */
  notice: (action: Action) => void;
  showError: (error: unknown) => void;
};

export function cancelGroupQueued(
  action: Extract<Action, { type: "cancelGroupQueued" }>,
  send: Send,
): void {
  void api(`/api/groups/${action.groupId}/queue/${action.queueId}`, { method: "DELETE" })
    .then(() => {
      send.dispatch(action);
      action.onCancelled?.();
    })
    .catch(send.showError);
}

export function steerGroupQueued(
  action: Extract<Action, { type: "steerGroupQueued" }>,
  send: Send,
): void {
  void api(`/api/groups/${action.groupId}/queue/${action.queueId}/steer`, {
    method: "POST",
    body: JSON.stringify({ threadId: action.threadId, ...(action.force ? { force: true } : {}) }),
  })
    .then((body) => {
      if ((body?.steered === true || body?.unconfirmed === true) && Array.isArray(body.messages) && typeof body.threadId === "string") {
        for (const message of body.messages) {
          send.dispatch({ type: "messageAdded", threadId: body.threadId, message });
        }
        for (const queueId of body.queueIds ?? []) {
          send.dispatch({ type: "consumePendingQueued", threadId: body.threadId, queueId });
        }
        if (body.unconfirmed === true) {
          send.notice({ type: "notice", notice: { kind: "note", botName: null, text: t("composer.queued.roomSteerUnconfirmed"), threadId: body.threadId } });
        }
      } else if (body?.queued === true) {
        const key = body.blockedBy === "addressee" ? "composer.queued.roomSteerAddressee"
          : body.blockedBy === "speaker" ? "composer.queued.roomSteerSpeaker"
            : body.blockedBy === "engine" ? "composer.queued.roomSteerEngine"
              : body.blockedBy === "turn" ? "composer.queued.roomSteerTurn"
                : body.blockedBy === "ahead" ? "composer.queued.roomSteerAhead"
                  : body.blockedBy === "pending" ? "composer.queued.roomSteerPending"
                    : body.blockedBy === "interrupted" ? "composer.queued.roomSteerInterrupted"
                      : body.blockedBy === "pointed" ? "composer.queued.roomSteerPointed" : "composer.queued.roomSteerHeld";
        send.notice({ type: "notice", notice: body.blockedBy === "images" ? { kind: "steer-images", botName: null, threadId: body.threadId } : { kind: "note", botName: null, text: t(key), threadId: body.threadId } });
      } else if (body?.ok === true && typeof body.threadId === "string" && body.started !== true) {
        send.notice({ type: "notice", notice: { kind: "note", botName: null, text: t("composer.queued.roomSteerJoined"), threadId: body.threadId } });
      }
      action.onSettled?.();
    })
    .catch((error) => {
      send.showError(error);
      action.onError?.();
    });
}
