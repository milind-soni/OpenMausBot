import { setImmediate as nextTick } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { TurnNotStartedError, type ProviderInstance, type RuntimeEvent, type RuntimeEventListener, type SendTurnInput } from "./contracts.ts";
import { EngineMemory, engineMemoryOptions, withEngineMemory } from "./engine-memory.ts";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture(send?: (input: SendTurnInput, turnId: string) => Promise<{ turnId: string }>, gate?: EngineMemory, hasSession = () => true, announce = true) {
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
        if (announce) emit({ type: "turn.started", threadId: input.threadId, turnId });
        return send ? send(input, turnId) : { turnId };
      },
      interruptTurn: async () => {}, respondToRequest: async () => "unavailable", hasSession, stopAll: async () => {},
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

describe("desktop turn admission", () => {
  const desktop = (value?: string, log: (line: string) => void = () => {}) => new EngineMemory({
    ...engineMemoryOptions({ OMB_DESKTOP_PARENT: "1", OMB_TURNS_MAX_RUNNING: value }, "linux", log),
    read: () => { throw new Error("desktop turns do not check memory"); },
  });

  it("only opts in for an explicit positive integer and leaves Cloud and server settings alone", () => {
    const lines: string[] = [], log = (line: string) => lines.push(line);
    const inactive = ["", "auto", "off", "0", "00", "-1", "1.5", "2e1", "9007199254740992", "9".repeat(400)];
    for (const value of [undefined, ...inactive]) {
      const memory = desktop(value, log);
      expect([memory.enabled, memory.gatesTurns, memory.counts().most]).toEqual([false, false, null]);
    }
    expect(lines).toEqual(inactive.map(() => "desktop: OMB_TURNS_MAX_RUNNING inactive"));
    const memory = desktop(" 02 ", log);
    expect(lines.at(-1)).toContain("limits turns to 2");
    expect([memory.enabled, memory.selfHosted(), memory.limited(), memory.idleEnginesAllowed()]).toEqual([false, false, true, Infinity]);
    const env = { OMB_TURNS_MAX_RUNNING: "2" };
    expect(engineMemoryOptions(env, "linux")).toEqual({ enabled: true, host: "server", turns: 2 });
    expect(new EngineMemory(engineMemoryOptions({ ...env, OMB_DESKTOP_PARENT: "1", OMB_CLOUD_ROLE: "team" }, "linux")).most()).toBeUndefined();
  });

  it("shares places across adapters, counts burst work and releases the queue on completion", async () => {
    const memory = desktop("2"), a = fixture(undefined, memory), b = fixture(undefined, memory);
    memory.useCap({ most: () => undefined, waitsOnOthers: () => false, laneOwned: (id) => id === "burst" });
    const notices: string[] = [];
    b.adapter.onEvent((event) => { if (event.type === "runtime.notice" && event.text) notices.push(event.text.key); });
    const [one, two] = await Promise.all([a.adapter.sendTurn(input("one")), b.adapter.sendTurn(input("two"))]);
    const waiting = b.adapter.sendTurn(input("burst"));
    await nextTick();
    expect(memory.counts()).toMatchObject({ running: 2, queued: 1, most: 2 });
    expect(notices).toEqual(["server.room.turns"]);
    expect(memory.laneHasRoom()).toBe(false);
    expect(b.sent.map((turn) => turn.threadId)).toEqual(["two"]);
    expect(a.inputs[0]!.engineAdmission).toBeUndefined();
    a.complete("one", one.turnId);
    const three = await waiting;
    b.complete("two", two.turnId);
    b.complete("burst", three.turnId);
    await nextTick();
    expect(memory.counts()).toMatchObject({ running: 0, queued: 0, queuedEver: 1 });
  });

  it.each(["interrupt", "stopAll"] as const)("honors %s between admission and dispatch", async (action) => {
    const f = fixture(undefined, desktop("1"));
    const send = expect(f.adapter.sendTurn(input("cancel"))).rejects.toBeInstanceOf(TurnNotStartedError);
    if (action === "interrupt") await f.adapter.interruptTurn("cancel");
    else { await Promise.resolve(); await f.adapter.stopAll(); }
    await send;
    expect(f.sent).toEqual([]);
    expect(f.memory.counts()).toMatchObject({ running: 0, queued: 0 });
  });

  it("keeps a running thread's place if it receives a duplicate send", async () => {
    const f = fixture(undefined, desktop("1"));
    const first = await f.adapter.sendTurn(input("same"));
    await expect(f.adapter.sendTurn(input("same"))).rejects.toThrow(/already running/);
    const waiting = f.adapter.sendTurn(input("other"));
    expect(f.memory.counts()).toMatchObject({ running: 1, queued: 1 });
    f.complete("same", first.turnId);
    f.complete("other", (await waiting).turnId);
    expect(f.sent.map((turn) => turn.threadId)).toEqual(["same", "other"]);
  });

  it("keeps a pending start even before the driver has a session", async () => {
    const f = fixture(undefined, desktop("1"), () => false);
    const first = f.adapter.sendTurn(input("same"));
    await expect(f.adapter.sendTurn(input("same"))).rejects.toThrow(/already running/);
    f.complete("same", (await first).turnId);
    await nextTick();
    expect(f.memory.counts().running).toBe(0);
  });

  it("retains the slot before a replacement driver announces its ID", async () => {
    const pending = deferred<{ turnId: string }>();
    const f = fixture(async (_, turnId) => turnId === "turn-3" ? pending.promise : { turnId }, desktop("1"), () => true, false);
    const old = await f.adapter.sendTurn(input("same"));
    const other = f.adapter.sendTurn(input("other"));
    await f.adapter.interruptTurn("same", old.turnId);
    const cancelled = expect(f.adapter.sendTurn(input("same"))).rejects.toBeInstanceOf(TurnNotStartedError);
    const running = await other;
    await f.adapter.interruptTurn("same");
    await cancelled;
    f.complete("other", running.turnId);
    const replacement = f.adapter.sendTurn(input("same"));
    await nextTick();
    expect(f.sent).toHaveLength(3);
    f.complete("same", old.turnId);
    await nextTick();
    expect(f.memory.counts().running).toBe(1);
    pending.resolve({ turnId: "turn-3" });
    f.complete("same", (await replacement).turnId);
  });

  it("ignores late results after cancelling an intervening queued turn", async () => {
    const f = fixture(undefined, desktop("1"));
    const prior = await f.adapter.sendTurn(input("same"));
    const other = f.adapter.sendTurn(input("other"));
    await f.adapter.interruptTurn("same", prior.turnId);
    const stopped = expect(f.adapter.sendTurn(input("same"))).rejects.toBeInstanceOf(TurnNotStartedError);
    const active = await other;
    await f.adapter.interruptTurn("same");
    await stopped;
    const next = f.adapter.sendTurn(input("same"));
    f.complete("same", prior.turnId);
    await nextTick();
    expect(f.memory.counts()).toMatchObject({ running: 1, queued: 1 });
    f.complete("other", active.turnId);
    f.complete("same", (await next).turnId);
    await nextTick();
    expect(f.memory.counts()).toMatchObject({ running: 0, queued: 0 });
  });

  it("allows a follow-up after interrupt without letting the late result release it", async () => {
    const f = fixture(undefined, desktop("1"));
    const prior = await f.adapter.sendTurn(input("same"));
    await f.adapter.interruptTurn("same", prior.turnId);
    const next = f.adapter.sendTurn(input("same"));
    f.complete("same", prior.turnId);
    const live = await next;
    const waiting = f.adapter.sendTurn(input("other"));
    await nextTick();
    expect(f.memory.counts()).toMatchObject({ running: 1, queued: 1 });
    f.complete("same", live.turnId);
    f.complete("other", (await waiting).turnId);
  });

  it("cancels a waiter without freeing the running slot and lets delegated work proceed at one", async () => {
    const memory = desktop("1"), f = fixture(undefined, memory);
    const parent = await f.adapter.sendTurn(input("parent"));
    const cancelled = expect(f.adapter.sendTurn(input("cancel"))).rejects.toBeInstanceOf(TurnNotStartedError);
    await f.adapter.interruptTurn("cancel");
    await cancelled;
    expect(memory.counts()).toMatchObject({ running: 1, queued: 0 });
    const waiting = f.adapter.sendTurn(input("child"));
    expect(memory.counts().queued).toBe(1);
    memory.useCap({ most: () => undefined, waitsOnOthers: (id) => id === "parent" });
    memory.wake();
    const child = await waiting;
    expect(f.sent.map((turn) => turn.threadId)).toEqual(["parent", "child"]);
    f.complete("child", child.turnId);
    f.complete("parent", parent.turnId);
    await nextTick();
    expect(memory.counts()).toMatchObject({ running: 0, queued: 0 });
  });
});
