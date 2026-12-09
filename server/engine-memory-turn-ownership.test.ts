import { setImmediate as nextTick } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { TurnNotStartedError, type ProviderInstance, type RuntimeEvent, type RuntimeEventListener, type SendTurnInput } from "./contracts.ts";
import { EngineMemory, withEngineMemory } from "./engine-memory.ts";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture(send?: (input: SendTurnInput, turnId: string) => Promise<{ turnId: string }>, gate?: EngineMemory) {
  const listeners = new Set<RuntimeEventListener>(), sent: Array<{ threadId: string; turnId: string }> = [], inputs: SendTurnInput[] = [];
  const memory = gate ?? new EngineMemory({ enabled: true, host: "cloud", tickMs: 5,
    read: () => ({ totalBytes: 16 * 1024 ** 3, availableBytes: 15 * 1024 ** 3, swapFreeBytes: 0, oomKills: 0, fullStall10: 0 }), groups: () => new Map(), log: () => {} });
  const emit = (item: Partial<RuntimeEvent>) => {
    for (const listener of listeners) listener({ eventId: "fixture", createdAt: "", provider: "opencodeGo", ...item } as RuntimeEvent);
  };
  const instance = withEngineMemory({ instanceId: "fixture", driverKind: "opencodeGo", displayName: "Fixture", enabled: true,
    models: { default: "fixture", options: [] }, snapshot: async () => ({ state: "available" }), dispose: async () => {},
    adapter: {
      provider: "opencodeGo", capabilities: { sessionModelSwitch: "unsupported", engineAdmission: true },
      sendTurn: async (input: SendTurnInput) => {
        const turnId = `turn-${sent.length + 1}`; sent.push({ threadId: input.threadId, turnId }); inputs.push(input);
        emit({ type: "turn.started", threadId: input.threadId, turnId });
        return send ? send(input, turnId) : { turnId };
      },
      interruptTurn: async () => {}, respondToRequest: async () => "unavailable", hasSession: () => true, stopAll: async () => {},
      onEvent: (listener: RuntimeEventListener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    },
  } as ProviderInstance, memory);
  const complete = (threadId: string, turnId: string) => emit({ type: "turn.completed", threadId, turnId, ok: true, stopReason: null, cost: null });
  return { memory, adapter: instance.adapter, sent, inputs, complete };
}
const input = (threadId: string): SendTurnInput => ({ threadId, text: "fixture" });

describe("memory admission follows a logical turn", () => {
  it("releases its predecessor's reservation before a successor seeks real memory beside another turn", async () => {
    let availableBytes = 4 * 1024 ** 3;
    const memory = new EngineMemory({ enabled: true, host: "cloud", tickMs: 60_000,
      read: () => ({ totalBytes: 4 * 1024 ** 3, availableBytes, swapFreeBytes: 0, oomKills: 0, fullStall10: 0 }),
      groups: () => new Map(), log: () => {} });
    const f = fixture(async (turn, turnId) => { await turn.engineAdmission!("process"); return { turnId }; }, memory);
    const old = await f.adapter.sendTurn(input("thread"));
    const unrelated = await f.adapter.sendTurn(input("unrelated"));
    availableBytes = 2 * 1024 ** 3;
    let admitted = false, successor!: Promise<{ turnId: string }>;
    const off = f.adapter.onEvent(event => {
      if (event.type === "turn.completed" && event.turnId === old.turnId) {
        successor = f.adapter.sendTurn(input("thread")).then(result => { admitted = true; return result; });
      }
    });
    f.complete("thread", old.turnId);
    await nextTick(); await nextTick();
    try {
      expect(admitted).toBe(true);
      expect(memory.counts()).toMatchObject({ running: 2, queued: 0, queuedEver: 0 });
      expect(availableBytes).toBe(2 * 1024 ** 3);
    } finally {
      off(); f.complete("unrelated", unrelated.turnId);
      const current = await successor;
      f.complete("thread", current.turnId);
      await nextTick();
    }
    expect(memory.counts()).toMatchObject({ running: 0, queued: 0 });
  });

  it("does not abort the current retry's admission for a stale turn ID", async () => {
    const f = fixture();
    let signal!: AbortSignal;
    vi.spyOn(f.memory, "admit").mockImplementation(async (_thread, abort) => {
      signal = abort;
      return new Promise((resolve) => abort.addEventListener("abort", () => resolve(false), { once: true }));
    });
    const running = await f.adapter.sendTurn(input("thread"));
    const admission = f.inputs[0].engineAdmission!("process");
    const refused = expect(admission).rejects.toBeInstanceOf(TurnNotStartedError);
    await f.adapter.interruptTurn("thread", "previous-turn");
    expect(signal.aborted).toBe(false);
    await f.adapter.interruptTurn("thread", running.turnId);
    await refused;
    expect(signal.aborted).toBe(true);
    f.complete("thread", running.turnId);
  });

  it("retains the permit of work started synchronously by its predecessor's terminal event", async () => {
    const f = fixture();
    let limit: number | undefined;
    f.memory.useCap({ most: () => limit, waitsOnOthers: () => false });
    const old = await f.adapter.sendTurn(input("thread"));
    let next!: Promise<{ turnId: string }>;
    f.adapter.onEvent((event) => { if (event.type === "turn.completed" && event.turnId === old.turnId) next = f.adapter.sendTurn(input("thread")); });
    f.complete("thread", old.turnId);
    const current = await next;
    limit = 1;
    const other = f.adapter.sendTurn(input("other"));
    await nextTick();
    expect(f.sent.map((turn) => turn.threadId)).toEqual(["thread", "thread"]);
    f.complete("thread", current.turnId);
    const last = await other;
    expect(f.sent.map((turn) => turn.threadId)).toEqual(["thread", "thread", "other"]);
    f.complete("other", last.turnId);
  });

  it("does not release a replacement permit when the completed send rejects late", async () => {
    const oldSend = deferred<{ turnId: string }>();
    const f = fixture(async (_input, turnId) => turnId === "turn-1" ? oldSend.promise : { turnId });
    f.memory.useCap({ most: () => 1, waitsOnOthers: () => false });
    const first = f.adapter.sendTurn(input("thread"));
    const failure = expect(first).rejects.toThrow("late send failure");
    await nextTick();
    f.complete("thread", "turn-1");
    const current = await f.adapter.sendTurn(input("thread"));
    oldSend.reject(new Error("late send failure")); await failure;
    const other = f.adapter.sendTurn(input("other"));
    await nextTick();
    expect(f.sent.map((turn) => turn.threadId)).toEqual(["thread", "thread"]);
    f.complete("thread", current.turnId);
    const last = await other;
    f.complete("other", last.turnId);
  });
});
