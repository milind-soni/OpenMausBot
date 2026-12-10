import { describe, expect, it } from "vitest";

import { reviewSignal } from "./review-signals.ts";
import type { ReviewMessage } from "./skill-review.ts";

const say = (role: "user" | "bot", text: string, turnId?: string): ReviewMessage => ({ role, kind: "text", text, ...(turnId ? { turnId } : {}) });
const tool = (turnId: string, name: string, ok: boolean): ReviewMessage => ({ role: "bot", kind: "activity", turnId, tool: { name, ok } });

describe("review signals", () => {
  it("finds a tool that recovered, and never a word in the message (remember, no, too long)", () => {
    expect(reviewSignal([say("bot", "Hi", "t0"), say("user", "Please remember I want metric units."), say("bot", "Noted", "t1")], "t1", "b", false)).toBeNull();
    expect(reviewSignal([say("bot", "Report", "t0"), say("user", "Too long, five bullets at most."), say("bot", "Done", "t1")], "t1", "b", false)).toBeNull();
    expect(reviewSignal([say("user", "Build it"), tool("t1", "Bash", false), tool("t1", "Bash", false), tool("t1", "Bash", true), say("bot", "Built", "t1")], "t1", "b", false)).toBe("tool-recovery");
    expect(reviewSignal([say("user", "Build it"), tool("t1", "Bash", false), tool("t1", "Bash", true), say("bot", "Built", "t1")], "t1", "b", false)).toBeNull();
    expect(reviewSignal([say("bot", "Done", "t0"), say("user", "No problem, thanks!"), say("bot", "Anytime", "t1")], "t1", "b", false)).toBeNull();
    expect(reviewSignal([say("bot", "Done", "t0"), say("user", "No, use the 2025 numbers."), say("bot", "Fixed", "t1")], "t1", "b", false)).toBeNull();
    expect(reviewSignal([say("user", "Please remember this"), say("bot", "Ok", "t0"), say("user", "Write the weekly report."), say("bot", "Here", "t1")], "t1", "b", false)).toBeNull();
  });
});
