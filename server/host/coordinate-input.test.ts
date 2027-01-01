import { describe, expect, it } from "vitest";
import { invalidCoordinateAmendment, parseCoordinateInput } from "./coordinate-input.ts";

const base = { botIds: ["bot"], message: "Change the destination", thread: "existing-thread", amend: true };

describe("coordinate input for an exact assignment amendment", () => {
  it("allows a single existing teammate task only in the direct Chief chat", () => {
    const parsed = parseCoordinateInput(base);
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error("input was not parsed");
    expect(invalidCoordinateAmendment(parsed.data, "chief", () => true)).toBe(false);
    expect(invalidCoordinateAmendment(parsed.data, "chief", () => false)).toBe(true);
    expect(invalidCoordinateAmendment(parsed.data, "bot", () => true)).toBe(true);
  });
  it.each([
    { thread: "new" }, { thread: "standing" }, { botIds: ["bot", "other"] },
    { consult: true }, { rework: true }, { reply: "none" }, { title: "rename" },
    { done_when: "new criteria" }, { answers: "other-assignment" }, { inMyFolder: true }, { modelSelection: { instanceId: "claude", model: "claude-opus-5" } },
  ])("rejects a combined action in an amendment: %j", change => {
    const parsed = parseCoordinateInput({ ...base, ...change });
    if (!parsed.success) throw new Error("input was not parsed");
    expect(invalidCoordinateAmendment(parsed.data, "chief", () => true)).toBe(true);
  });
  it("preserves normal handoffs and rejects duplicate bot ids", () => {
    const parsed = parseCoordinateInput({ botIds: ["bot"], message: "Build" });
    if (!parsed.success) throw new Error("input was not parsed");
    expect(parsed.data.thread).toBe("standing");
    expect(invalidCoordinateAmendment(parsed.data, "chief", () => false)).toBe(false);
    expect(parseCoordinateInput({ botIds: ["bot", "bot"], message: "Build" }).success).toBe(false);
    const picked = parseCoordinateInput({ botIds: ["bot"], message: "Build", thread: "new", modelSelection: { instanceId: "claude", model: "claude-opus-5" } });
    if (!picked.success) throw new Error("input was not parsed");
    expect(picked.data.modelSelection).toEqual({ instanceId: "claude", model: "claude-opus-5" });
  });
});
