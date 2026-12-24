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
const notice = (id: string) => ({
  id, role: "bot", kind: "activity" as const,
  tool: { name: "notice: Claude is signed out.", ok: true, setup: true },
});
const digest = (id: string, turnSucceeded?: boolean) => ({
  id, role: "bot", kind: "digest" as const, ...(turnSucceeded !== undefined ? { turnSucceeded } : {}),
});
const failed = (id: string, cause = "unknown_model", flags?: { partial?: boolean; unsent?: true }) => ({
  id, role: "bot", kind: "activity" as const, tool: failedTurnTool(cause, flags),
});

describe("retryPreservesLiveSession", () => {
  it("keeps the live session when Retry follows an unsent startup failure", () => {
    expect(retryPreservesLiveSession([user("u1"), failed("e1", "unknown_model", { unsent: true })], "u1")).toBe(true);
    expect(retryPreservesLiveSession([user("u1"), retrying("r1"), failed("e1", "rpc_error", { unsent: true })], "u1")).toBe(true);
    expect(retryPreservesLiveSession([user("u1"), failed("e1", "signed out", { unsent: true }), notice("n1")], "u1")).toBe(true);
    expect(retryPreservesLiveSession([user("u1"), failed("e1", "auth_required", { unsent: true }), digest("d1")], "u1")).toBe(true);
    expect(retryPreservesLiveSession([user("u1"), failed("e1", "auth_required", { unsent: true }), digest("d1", false)], "u1")).toBe(true);
  });

  it("rewinds when the failure row does not prove the prompt was never sent", () => {
    expect(retryPreservesLiveSession([user("u1"), failed("e1", "max_tokens")], "u1")).toBe(false);
    expect(retryPreservesLiveSession([user("u1"), failed("e1", "unknown_model")], "u1")).toBe(false);
  });

  it("rewinds when a successful digest sits between the source and a later unsent failure", () => {
    expect(retryPreservesLiveSession([user("u1"), digest("d1", true), failed("e1", "x", { unsent: true })], "u1")).toBe(false);
  });

  it("rewinds when the model already answered or ran a tool", () => {
    expect(retryPreservesLiveSession([user("u1"), reply("a1"), failed("e1", "x", { unsent: true })], "u1")).toBe(false);
    expect(retryPreservesLiveSession([user("u1"), toolOk("t1"), failed("e1", "x", { unsent: true })], "u1")).toBe(false);
    expect(retryPreservesLiveSession([user("u1"), failed("e1", "cut short", { partial: true, unsent: true })], "u1")).toBe(false);
  });

  it("rewinds for an ordinary edit with no failure after the source", () => {
    expect(retryPreservesLiveSession([user("u1")], "u1")).toBe(false);
    expect(retryPreservesLiveSession([user("u1"), reply("a1")], "u1")).toBe(false);
    expect(retryPreservesLiveSession([user("u1"), failed("e1", "x", { unsent: true })], "missing")).toBe(false);
  });
});
