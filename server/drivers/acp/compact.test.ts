import { describe, expect, it } from "vitest";
import { acpCompactionUpdate, grokCompactCompleted } from "./compact.ts";

describe("ACP compaction notices", () => {
  it("reads Grok's auto-compact completion on either notification name", () => {
    expect(grokCompactCompleted({ method: "_x.ai/session_notification", params: { update: { sessionUpdate: "auto_compact_completed" } } })).toBe(true);
    expect(grokCompactCompleted({ method: "x.ai/session_notification", params: { update: { sessionUpdate: "auto_compact_completed" } } })).toBe(true);
    expect(grokCompactCompleted({ method: "_x.ai/session_notification", params: { update: { sessionUpdate: "auto_compact_started" } } })).toBe(false);
    expect(grokCompactCompleted({ method: "session/update", params: { update: { sessionUpdate: "auto_compact_completed" } } })).toBe(false);
  });

  it("reads a compaction session update", () => {
    expect(acpCompactionUpdate({ sessionUpdate: "compaction" })).toBe(true);
    expect(acpCompactionUpdate({ sessionUpdate: "usage_update" })).toBe(false);
  });
});
