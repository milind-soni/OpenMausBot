import { describe, expect, it } from "vitest";
import { acpCompactionUpdate, compactResult, createAcpCompactSession, grokCompactCompleted } from "./compact.ts";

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

  it("treats an empty extension acknowledgement as success and a cancelled stop as failure", () => {
    expect(compactResult({})).toEqual({ ok: true, usage: null, model: null });
    expect(compactResult({ stopReason: "end_turn" })).toEqual({ ok: true, usage: null, model: null });
    expect(compactResult({ stopReason: "cancelled" })).toEqual({ ok: false, reason: "stopped" });
    expect(compactResult({}, AbortSignal.abort())).toEqual({ ok: false, reason: "stopped" });
  });
});

describe("ACP compactSession", () => {
  const session = (request: (method: string) => Promise<unknown>, send: (obj: unknown) => void = () => {}, commands: Iterable<string> = ["compact"]) => ({
    sessionId: "s1",
    closing: false,
    dead: false,
    current: null,
    compacting: false,
    commands: new Set(commands),
    acp: { request: (method: string) => request(method), send },
  });

  it("sends session/cancel as a notification and does not report a cancelled compact as success", async () => {
    const sent: unknown[] = [];
    let finish: ((value: unknown) => void) | undefined;
    const held = session(
      () => new Promise((resolve) => { finish = resolve; }),
      (obj) => { sent.push(obj); finish?.({ stopReason: "cancelled" }); },
    );
    const compact = createAcpCompactSession({
      native: true,
      sessions: new Map([["t1", held]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
    });
    const abort = new AbortController();
    const pending = compact("t1", { session: "s1", signal: abort.signal });
    abort.abort();
    await expect(pending).resolves.toEqual({ ok: false, reason: "stopped" });
    expect(sent).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }]);
    expect(held.compacting).toBe(false);
  });

  it("keeps a successful compact from a cancelled reply", async () => {
    const compact = createAcpCompactSession({
      native: true,
      sessions: new Map([["t1", session(async () => ({ stopReason: "cancelled" }))]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
    });
    await expect(compact("t1", { session: "s1" })).resolves.toEqual({ ok: false, reason: "stopped" });
  });

  it("does not start a fallback compact request after Stop", async () => {
    const methods: string[] = [];
    let rejectFirst: ((error: unknown) => void) | undefined;
    const held = session((method) => {
      methods.push(method);
      if (method === "_x.ai/compact_conversation") return new Promise((_, reject) => { rejectFirst = reject; });
      return Promise.resolve({});
    });
    const compact = createAcpCompactSession({
      native: true,
      sessions: new Map([["t1", held]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
    });
    const abort = new AbortController();
    const pending = compact("t1", { session: "s1", signal: abort.signal });
    await expect.poll(() => methods).toEqual(["_x.ai/compact_conversation"]);
    abort.abort();
    rejectFirst?.({ code: -32601 });
    await expect(pending).resolves.toEqual({ ok: false, reason: "stopped" });
    expect(methods).toEqual(["_x.ai/compact_conversation"]);
  });

  it("does not send /compact to a session that does not advertise compact", async () => {
    const methods: string[] = [];
    const compact = createAcpCompactSession({
      native: true,
      sessions: new Map([["t1", session(async (method) => {
        methods.push(method);
        throw { code: -32601 };
      }, () => {}, [])]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
    });
    await expect(compact("t1", { session: "s1" })).resolves.toEqual({ ok: false, reason: "this agent does not compact its own session" });
    expect(methods).toEqual(["_x.ai/compact_conversation", "x.ai/compact_conversation"]);
  });
});
