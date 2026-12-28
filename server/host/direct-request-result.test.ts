import { expect, it } from "vitest";
import type { WireMessage as Message } from "../../shared/wire.ts";
import { buildGuardedRequestSnapshot, resumedReportAnchor, trackedRequestCompletion } from "./direct-request-result.ts";

const source: Message = { id: "original", at: 1, role: "user", kind: "text", text: "First request", sendId: "send-original", requestPending: true };
const newer: Message = { id: "new", at: 2, role: "user", kind: "text", text: "A separate request" };
const result: Message = {
  id: "answer", at: 3, role: "bot", kind: "text", text: "First result", requestMessageId: source.id,
  turnId: "review-turn", turnTerminal: true, turnSucceeded: true,
};
const root = { id: "root", status: "completed", sourceMessageId: source.id };

it("uses a restored report anchor for the old receipt without treating it as a guarded request owner", () => {
  const active = [source, newer, result];
  const reportAnchor = resumedReportAnchor(active, root.id, source.id);
  const current = { generation: "g", turnId: result.turnId! };
  const resumed = { ...current, reportAnchor };
  expect(trackedRequestCompletion(active, new Set(), resumed, root)?.source.id).toBe(source.id);
  expect(trackedRequestCompletion(active, new Set(), current, root)).toBeUndefined();
  const snapshot = (owner: typeof current & { messageId?: string; reportAnchor?: typeof reportAnchor }) =>
    buildGuardedRequestSnapshot([source], source.id, source.sendId!, () => ({ busy: true, owner }), () => false);
  expect(snapshot(current).phase).toBe("untracked");
  expect(snapshot(resumed).phase).toBe("untracked");
  expect(snapshot({ ...resumed, messageId: source.id }).phase).toBe("working");
});

it("does not close an old receipt without its exact completed assignment and successful bound result", () => {
  const active = [source, newer, result];
  const owner = { turnId: result.turnId!, reportAnchor: resumedReportAnchor(active, root.id, source.id) };
  expect(trackedRequestCompletion(active, new Set(), owner, { ...root, id: "different" })).toBeUndefined();
  expect(trackedRequestCompletion(active, new Set(), owner, { ...root, status: "waiting" })).toBeUndefined();
  expect(trackedRequestCompletion([source, newer, { ...result, turnSucceeded: false }], new Set(), owner, root)).toBeUndefined();
  expect(resumedReportAnchor([{ ...source, requestCancelled: true }], root.id, source.id)).toBeUndefined();
});
