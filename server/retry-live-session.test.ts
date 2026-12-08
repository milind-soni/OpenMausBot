import { describe, expect, it } from "vitest";

import { failedTurnTool } from "../shared/failed-turn.ts";
import { retryPreservesLiveSession } from "./retry-live-session.ts";

const user = (id: string) => ({ id, role: "user", kind: "text" as const });
const reply = (id: string) => ({ id, role: "bot", kind: "text" as const });
const toolOk = (id: string) => ({
  id, role: "bot", kind: "activity" as const, tool: { name: "Bash", ok: true },
});
const retrying = (id: string) => ({
  id, role: "bot", kind: "activity" as const,
  tool: { name: "retrying — attempt 2/3 in 1s — network", ok: true },
});
const failed = (id: string, cause = "unknown_model", flags?: { partial?: boolean }) => ({
  id, role: "bot", kind: "activity" as const, tool: failedTurnTool(cause, flags),
});

describe("retryPreservesLiveSession", () => {
  it("keeps the live session when Retry follows only a startup failure", () => {
    expect(retryPreservesLiveSession([user("u1"), failed("e1")], "u1")).toBe(true);
    expect(retryPreservesLiveSession([user("u1"), retrying("r1"), failed("e1")], "u1")).toBe(true);
  });

  it("rewinds when the model already answered or ran a tool", () => {
    expect(retryPreservesLiveSession([user("u1"), reply("a1"), failed("e1")], "u1")).toBe(false);
    expect(retryPreservesLiveSession([user("u1"), toolOk("t1"), failed("e1")], "u1")).toBe(false);
    expect(retryPreservesLiveSession([user("u1"), failed("e1", "cut short", { partial: true })], "u1")).toBe(false);
  });

  it("rewinds for an ordinary edit with no failure after the source", () => {
    expect(retryPreservesLiveSession([user("u1")], "u1")).toBe(false);
    expect(retryPreservesLiveSession([user("u1"), reply("a1")], "u1")).toBe(false);
    expect(retryPreservesLiveSession([user("u1"), failed("e1")], "missing")).toBe(false);
  });
});
