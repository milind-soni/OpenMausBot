import { describe, expect, it, vi } from "vitest";
import { createAcpTurnObserver, observeAcpTurnUpdate, settleAcpTurnObserver } from "./turn-observer.ts";

describe("ACP turn observer helpers", () => {
  it("passes updates through unchanged when no observer is configured", () => {
    const update = { sessionUpdate: "tool_call", toolCallId: "tc-1" };
    expect(observeAcpTurnUpdate(undefined, update, "s-1")).toBe(update);
    expect(observeAcpTurnUpdate(undefined, null, "s-1")).toBeNull();
  });

  it("supports suppressing, rewriting, and settling a per-turn observer", () => {
    const onSettle = vi.fn();
    const seenMeta: Array<{ sessionId: string | null; rawParams?: Record<string, any> }> = [];
    const observer = createAcpTurnObserver(
      () => ({
        onUpdate: (update, meta) => {
          seenMeta.push(meta);
          if (update.drop) return null;
          if (update.rename) return { ...update, title: "Renamed" };
          return undefined;
        },
        onSettle,
      }),
      {
        instanceId: "inst-1",
        env: {},
        turn: { threadId: "t-1", text: "hi", cwd: "/tmp" },
        sessionId: () => "s-1",
        emit: () => {},
      },
    );

    const rawDrop = { sessionId: "s-1", _meta: { source: "drop" }, update: { drop: true } };
    const rawRename = { sessionId: "s-1", _meta: { source: "rename" }, update: { rename: true, title: "Old" } };
    expect(observeAcpTurnUpdate(observer, { drop: true }, "s-1", rawDrop)).toBeNull();
    expect(observeAcpTurnUpdate(observer, { rename: true, title: "Old" }, "s-1", rawRename)).toEqual({ rename: true, title: "Renamed" });
    const kept = { sessionUpdate: "agent_message_chunk", content: { text: "ok" } };
    expect(observeAcpTurnUpdate(observer, kept, "s-1")).toBe(kept);
    expect(seenMeta).toEqual([
      { sessionId: "s-1", rawParams: rawDrop },
      { sessionId: "s-1", rawParams: rawRename },
      { sessionId: "s-1", rawParams: undefined },
    ]);
    settleAcpTurnObserver(observer, { ok: true, stopReason: null });
    expect(onSettle).toHaveBeenCalledWith({ ok: true, stopReason: null });
  });
});
