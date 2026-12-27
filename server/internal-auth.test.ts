import { afterEach, describe, expect, it, vi } from "vitest";

import { InternalCapabilities } from "./internal-auth.ts";

afterEach(() => { vi.restoreAllMocks(); });

describe("a refused internal call", () => {
  const ended = /^unauthorized: this tool connection ended with its turn or was replaced/, unknown = /^unauthorized: this server did not give out/;
  const call = "POST /api/internal/peers";

  it("says when its bearer belonged to a turn that ended, and nothing of one never given out", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const held = new InternalCapabilities<{ threadId: string }>();
    held.set("one", { threadId: "t1" }).set("two", { threadId: "t2" });
    held.delete("one");
    held.delete("never-held");
    expect(held.refusal("Bearer one", call)).toMatch(ended);
    for (const header of ["Bearer two-and-more", "Bearer never-held", "one", "", undefined, ["Bearer one", "Bearer one"]]) expect(held.refusal(header, call)).toMatch(unknown);
    // The same bearer serves the conversation's next turn.
    held.set("one", { threadId: "t1" });
    expect([held.get("one"), held.size]).toEqual([{ threadId: "t1" }, 2]);
    held.clear();
    expect(held.size).toBe(0);
    for (const token of ["one", "two"]) expect(held.refusal(`Bearer ${token}`, call)).toMatch(ended);
    for (let i = 0; i < 500; i++) held.set(`later-${i}`, { threadId: "t3" }).delete(`later-${i}`);
    expect(held.refusal("Bearer one", call)).toMatch(unknown);
  });

  it("is logged once a minute for the same call, without the bearer", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const held = new InternalCapabilities<object>();
    held.set("secret-bearer", {}).delete("secret-bearer");
    for (const at of [0, 1_000, 59_999, 60_000]) held.refusal("Bearer secret-bearer", call, at);
    held.refusal("Bearer secret-bearer", "GET /api/internal/usage", 60_000);
    expect(warn.mock.calls.map(([line]) => String(line).split(": ").slice(0, 2).join(": "))).toEqual([
      `internal api: refused ${call}`, `internal api: refused ${call}`, "internal api: refused GET /api/internal/usage"]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-bearer");
  });
});
