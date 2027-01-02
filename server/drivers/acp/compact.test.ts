import { afterEach, describe, expect, it } from "vitest";
import { acpCompactionUpdate, compactAcked, compactResult, createAcpCompactSession, grokCompactCompleted } from "./compact.ts";

const TIMEOUT_ENV = ["OMB_ACP_COMPACT_TIMEOUT_MS", "OMB_ACP_COMPACT_CANCEL_MS"] as const;

afterEach(() => {
  for (const name of TIMEOUT_ENV) delete process.env[name];
});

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
    expect(compactAcked({})).toBe(true);
    expect(compactAcked({ stopReason: "end_turn" })).toBe(true);
    expect(compactAcked({ stopReason: "cancelled" })).toBe(false);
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

  it("forgets the prompt receipt when Stop races a successful compact reply", async () => {
    const forgotten: Array<[string, string]> = [];
    let finish: ((value: unknown) => void) | undefined;
    const held = session(() => new Promise((resolve) => { finish = resolve; }));
    const compact = createAcpCompactSession({
      native: true,
      sessions: new Map([["t1", held]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
      forget: (threadId, sessionId) => { forgotten.push([threadId, sessionId]); },
    });
    const abort = new AbortController();
    const pending = compact("t1", { session: "s1", signal: abort.signal });
    abort.abort();
    finish?.({ stopReason: "end_turn" });
    await expect(pending).resolves.toEqual({ ok: false, reason: "stopped" });
    expect(forgotten).toEqual([["t1", "s1"]]);
  });

  it("forgets the prompt receipt when Stop races an empty compact acknowledgement", async () => {
    const forgotten: Array<[string, string]> = [];
    let finish: ((value: unknown) => void) | undefined;
    const held = session(() => new Promise((resolve) => { finish = resolve; }));
    const compact = createAcpCompactSession({
      native: true,
      sessions: new Map([["t1", held]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
      forget: (threadId, sessionId) => { forgotten.push([threadId, sessionId]); },
    });
    const abort = new AbortController();
    const pending = compact("t1", { session: "s1", signal: abort.signal });
    abort.abort();
    finish?.({});
    await expect(pending).resolves.toEqual({ ok: false, reason: "stopped" });
    expect(forgotten).toEqual([["t1", "s1"]]);
  });

  it("keeps the prompt receipt when Stop ends in a cancelled compact reply", async () => {
    const forgotten: Array<[string, string]> = [];
    let finish: ((value: unknown) => void) | undefined;
    const held = session(
      () => new Promise((resolve) => { finish = resolve; }),
      () => { finish?.({ stopReason: "cancelled" }); },
    );
    const compact = createAcpCompactSession({
      native: true,
      sessions: new Map([["t1", held]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
      forget: (threadId, sessionId) => { forgotten.push([threadId, sessionId]); },
    });
    const abort = new AbortController();
    const pending = compact("t1", { session: "s1", signal: abort.signal });
    abort.abort();
    await expect(pending).resolves.toEqual({ ok: false, reason: "stopped" });
    expect(forgotten).toEqual([]);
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

  it("cancels a timed-out compact and keeps the session after the engine confirms", async () => {
    process.env.OMB_ACP_COMPACT_TIMEOUT_MS = "30";
    process.env.OMB_ACP_COMPACT_CANCEL_MS = "200";
    const sent: unknown[] = [];
    const retired: string[] = [];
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
      retire: (threadId) => { retired.push(threadId); },
    });
    await expect(compact("t1", { session: "s1" })).resolves.toEqual({ ok: false, reason: "stopped" });
    expect(sent).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }]);
    expect(retired).toEqual([]);
    expect(held.dead).toBe(false);
    expect(held.compacting).toBe(false);
  });

  it("rejects an overlapping compact without changing the running compaction", async () => {
    const idle: string[] = [];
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
      armIdle: (threadId) => { idle.push(`arm:${threadId}`); },
      stopIdle: (threadId) => { idle.push(`stop:${threadId}`); },
    });
    const firstAbort = new AbortController();
    const first = compact("t1", { session: "s1", signal: firstAbort.signal });
    expect(held.compacting).toBe(true);
    expect(idle).toEqual(["stop:t1"]);

    const secondAbort = new AbortController();
    await expect(compact("t1", { session: "s1", signal: secondAbort.signal })).resolves.toEqual({
      ok: false,
      reason: "a compaction is already running on this session",
    });
    expect(held.compacting).toBe(true);
    expect(idle).toEqual(["stop:t1"]);
    secondAbort.abort();
    expect(sent).toEqual([]);

    firstAbort.abort();
    await expect(first).resolves.toEqual({ ok: false, reason: "stopped" });
    expect(sent).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }]);
    expect(held.compacting).toBe(false);
    expect(idle).toEqual(["stop:t1", "arm:t1"]);

    const later = compact("t1", { session: "s1" });
    finish?.({});
    await expect(later).resolves.toEqual({ ok: true, usage: null, model: null });
    expect(held.compacting).toBe(false);
  });

  it("lets a later compact run after the previous one completes or fails", async () => {
    let attempt = 0;
    const held = session(async () => {
      attempt += 1;
      if (attempt === 2) throw new Error("compaction failed");
      return {};
    });
    const compact = createAcpCompactSession({
      native: true,
      sessions: new Map([["t1", held]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
    });
    await expect(compact("t1", { session: "s1" })).resolves.toEqual({ ok: true, usage: null, model: null });
    expect(held.compacting).toBe(false);
    await expect(compact("t1", { session: "s1" })).resolves.toEqual({ ok: false, reason: "compaction failed" });
    expect(held.compacting).toBe(false);
    await expect(compact("t1", { session: "s1" })).resolves.toEqual({ ok: true, usage: null, model: null });
    expect(held.compacting).toBe(false);
    expect(attempt).toBe(3);
  });

  it("starts the cancel grace period when Stop arrives and does not wait for the compact timeout", async () => {
    process.env.OMB_ACP_COMPACT_TIMEOUT_MS = "2000";
    process.env.OMB_ACP_COMPACT_CANCEL_MS = "40";
    const sent: unknown[] = [];
    const retired: string[] = [];
    const held = session(
      () => new Promise(() => {}),
      (obj) => { sent.push(obj); },
    );
    const compact = createAcpCompactSession({
      native: true,
      sessions: new Map([["t1", held]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
      retire: (threadId) => { retired.push(threadId); held.closing = true; held.dead = true; },
    });
    const abort = new AbortController();
    const pending = compact("t1", { session: "s1", signal: abort.signal });
    const started = Date.now();
    abort.abort();
    await expect(pending).resolves.toEqual({ ok: false, reason: "stopped" });
    expect(Date.now() - started).toBeLessThan(500);
    expect(sent).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }]);
    expect(retired).toEqual(["t1"]);
    expect(held.compacting).toBe(false);
  });

  it("keeps the session when Stop is confirmed before the cancel grace period ends", async () => {
    process.env.OMB_ACP_COMPACT_TIMEOUT_MS = "2000";
    process.env.OMB_ACP_COMPACT_CANCEL_MS = "200";
    const retired: string[] = [];
    let finish: ((value: unknown) => void) | undefined;
    const held = session(
      () => new Promise((resolve) => { finish = resolve; }),
      () => { finish?.({ stopReason: "cancelled" }); },
    );
    const compact = createAcpCompactSession({
      native: true,
      sessions: new Map([["t1", held]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
      retire: (threadId) => { retired.push(threadId); },
    });
    const abort = new AbortController();
    const pending = compact("t1", { session: "s1", signal: abort.signal });
    abort.abort();
    await expect(pending).resolves.toEqual({ ok: false, reason: "stopped" });
    expect(retired).toEqual([]);
    expect(held.dead).toBe(false);
    expect(held.compacting).toBe(false);
  });

  it("compacts a session that only advertises compact", async () => {
    const methods: string[] = [];
    const compact = createAcpCompactSession({
      native: false,
      sessions: new Map([["t1", session(async (method) => {
        methods.push(method);
        return { stopReason: "end_turn" };
      })]]),
      active: new Map(),
      armIdle() {},
      stopIdle() {},
    });
    await expect(compact("t1", { session: "s1" })).resolves.toEqual({ ok: true, usage: null, model: null });
    expect(methods).toEqual(["session/prompt"]);
  });

  it("retires a timed-out compact that ignores cancel and leaves the other session alone", async () => {
    process.env.OMB_ACP_COMPACT_TIMEOUT_MS = "30";
    process.env.OMB_ACP_COMPACT_CANCEL_MS = "30";
    const retired: string[] = [];
    const held = session(() => new Promise(() => {}));
    const other = { ...session(async () => ({})), sessionId: "s2" };
    const sessions = new Map([["t1", held], ["t2", other]]);
    const compact = createAcpCompactSession({
      native: true,
      sessions,
      active: new Map(),
      armIdle() {},
      stopIdle() {},
      retire: (threadId) => {
        retired.push(threadId);
        const current = sessions.get(threadId);
        if (!current) return;
        current.closing = true;
        current.dead = true;
        sessions.delete(threadId);
      },
    });
    await expect(compact("t1", { session: "s1" })).resolves.toEqual({ ok: false, reason: "_x.ai/compact_conversation timed out" });
    expect(retired).toEqual(["t1"]);
    expect(sessions.has("t1")).toBe(false);
    expect(sessions.get("t2")).toBe(other);
    expect(other.dead).toBe(false);
    expect(held.compacting).toBe(false);
  });
});
