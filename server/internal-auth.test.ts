import { afterEach, describe, expect, it, vi } from "vitest";

import { bearerForGrants, type SessionCredentials } from "./engine-prestart.ts";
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

  it("says of an engine started ahead of its conversation's next message that it is waiting for one, and still gives it nothing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const turns = new InternalCapabilities<{ threadId: string }>(), sessions: SessionCredentials = new Map();
    const bearer = bearerForGrants(sessions, "conversation-1", "bot-1 connectors", "{}");
    const told = turns.refusal(`Bearer ${bearer}`, call, sessions);
    expect(told).toBe("unauthorized: this tool connection is waiting for the next message in its conversation and works only while one is being answered.");
    expect([turns.get(bearer), turns.size]).toEqual([undefined, 0]);
    for (const secret of [bearer, "conversation-1", "bot-1"]) expect(told + JSON.stringify(warn.mock.calls)).not.toContain(secret);
    for (const header of [`Bearer ${bearer}-and-more`, "Bearer never-held", bearer, undefined]) expect(turns.refusal(header, call, sessions)).toMatch(unknown);
    turns.set(bearer, { threadId: "conversation-1" }).delete(bearer);
    expect(turns.refusal(`Bearer ${bearer}`, call, sessions)).toMatch(ended);
    sessions.delete("conversation-1");
    expect(new InternalCapabilities().refusal(`Bearer ${bearer}`, call, sessions)).toMatch(unknown);
  });

  it("is logged once a minute for the same call, without the bearer", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const held = new InternalCapabilities<object>();
    held.set("secret-bearer", {}).delete("secret-bearer");
    for (const at of [0, 1_000, 59_999, 60_000]) held.refusal("Bearer secret-bearer", call, undefined, at);
    held.refusal("Bearer secret-bearer", "GET /api/internal/usage", undefined, 60_000);
    expect(warn.mock.calls.map(([line]) => String(line).split(": ").slice(0, 2).join(": "))).toEqual([
      `internal api: refused ${call}`, `internal api: refused ${call}`, "internal api: refused GET /api/internal/usage"]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-bearer");
  });
});
