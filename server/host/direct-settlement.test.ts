import { describe, expect, it, vi } from "vitest";
import type { HandoffView } from "../coordinator.ts";
import { prepareHostTurnResult } from "./direct-settlement.ts";

const node = { id: "job", botId: "chief", threadId: "chat", createdAt: 0 } as HandoffView;
function deps() {
  return { computerParks: new Map<string, string>(), parkedSeats: new Map<string, string>(),
    parkedNodesToReconcile: new Set<string>(), rows: vi.fn(() => []),
    cards: vi.fn(() => [{ id: "card", waits: "a choice" }]), stopCards: vi.fn(),
    verified: vi.fn(), computerFreeNote: "seat ready" };
}

describe("direct coordination settlement", () => {
  it("parks unresolved cards, and does not treat an approval wait as a clean engine exit", () => {
    const d = deps();
    const result = prepareHostTurnResult(node, "turn", { ok: true, text: "", cleanEngineExit: true }, d);
    expect(result.cleanEngineExit).toBe(false);
    expect(result.cards?.ids).toEqual(["card"]);
    expect(d.parkedNodesToReconcile.has(node.id)).toBe(true);
    expect(d.verified).toHaveBeenCalledWith("chief", "chat");
  });
  it("retires only the current park, keeps the seat, and suppresses no-progress accounting", () => {
    const d = deps();
    d.computerParks.set("turn", "seat");
    d.computerParks.set("other-turn", "other-seat");
    const result = prepareHostTurnResult(node, "turn", { ok: false, text: "" }, d);
    expect(result.cap?.note).toBe("seat ready");
    expect(result.evidence?.okToolCalls).toBeUndefined();
    expect(d.parkedSeats.get(node.id)).toBe("seat");
    expect([...d.computerParks]).toEqual([["other-turn", "other-seat"]]);
  });
  it("closes only its own cards after a stall, without silently scheduling a retry", () => {
    const d = deps();
    const result = prepareHostTurnResult(node, "turn", { ok: false, stalled: true, text: "" }, d);
    expect(d.stopCards).toHaveBeenCalledWith("chat", new Set(["card"]));
    expect(result.cards).toBeUndefined();
    expect(d.parkedNodesToReconcile.size).toBe(0);
  });
});
