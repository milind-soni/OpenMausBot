import { isSideId } from "../../shared/side-question.ts";
import { userError } from "../user-errors.ts";

/** `side`: a /btw side conversation to keep, forked at its anchor with its turns after it. Bot conversations only. */
export function parseForkRequest(body: unknown, botThread = false): { messageId?: string; branchLeafId?: string; side?: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length === 1 && "messageId" in body && typeof body.messageId === "string") return { messageId: body.messageId };
  if (botThread && keys.length === 1 && "side" in body && isSideId(body.side)) return { side: body.side };
  if (!("latest" in body) || body.latest !== true) return null;
  if (keys.length === 1) return {};
  if (botThread && keys.length === 2 && "branchLeafId" in body && typeof body.branchLeafId === "string" && body.branchLeafId) {
    return { branchLeafId: body.branchLeafId };
  }
  return null;
}

export const FORK_BUSY = userError("serverError.forkBusy");
export const FORK_NO_TEXT = userError("serverError.forkNoText");
