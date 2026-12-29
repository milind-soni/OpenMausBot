import { describe, expect, it, vi } from "vitest";

import { createPostTurnHook } from "./post-turn-hook.ts";
import type { UsageRow } from "./usage-ledger.ts";

// tsconfig.server.json targets ES2023: Promise.withResolvers is ES2024.
function withResolvers<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const settle = () => new Promise((done) => setImmediate(done));

const hookUrl = "https://hooks.example.test/usage";

function row(overrides: Partial<UsageRow> = {}): UsageRow {
  return {
    at: "2026-12-19T09:00:00.000Z",
    botId: "b1",
    botName: "Scout",
    threadId: "t1",
    instanceId: "claude",
    driverKind: "claudeAgent",
    model: "claude-sonnet-5",
    input: 1200,
    output: 300,
    cachedInput: 900,
    costUsd: 0.012,
    costSource: "reported",
    billing: "metered",
    trigger: { kind: "routine", routineId: "r1", label: "Nightly", runId: "run-7" },
    turnId: "turn-1",
    outcome: { status: "ok" },
    reasoning: 120,
    usageStatus: "complete",
    ...overrides,
  };
}

const answering = () => vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) => new Response(null, { status: 204 }));
const bodies = (fetcher: ReturnType<typeof answering>) => fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));

describe("post-turn hook", () => {
  it("sends nothing while Off the grid is on", async () => {
    const fetcher = answering();
    const hook = createPostTurnHook({ config: () => ({ url: hookUrl }), offTheGrid: () => true, log: () => {}, fetch: fetcher });

    hook.turnSettled(row());
    await settle();

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("posts one settled record per complete turn, however many rows the turn booked", async () => {
    const fetcher = answering();
    const hook = createPostTurnHook({ config: () => ({ url: hookUrl }), log: () => {}, fetch: fetcher });

    hook.turnSettled(row());
    hook.turnSettled(row({ model: "claude-haiku-5", input: 10, output: 2, costUsd: 0.001 }));
    hook.turnSettled(row({ threadId: "t2", turnId: "turn-2" }));
    await settle();

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]?.[0]).toBe(hookUrl);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: "POST", redirect: "error", headers: { "content-type": "application/json" } });
    expect(bodies(fetcher)).toEqual([
      {
        botId: "b1", threadId: "t1", turnId: "turn-1", runId: "run-7", usageStatus: "complete",
        input: 1200, cachedInput: 900, output: 300, reasoning: 120, costUsd: 0.012, costSource: "reported", billing: "metered",
        model: "claude-sonnet-5", driverKind: "claudeAgent", outcome: { status: "ok" },
      },
      {
        botId: "b1", threadId: "t2", turnId: "turn-2", runId: "run-7", usageStatus: "complete",
        input: 1200, cachedInput: 900, output: 300, reasoning: 120, costUsd: 0.012, costSource: "reported", billing: "metered",
        model: "claude-sonnet-5", driverKind: "claudeAgent", outcome: { status: "ok" },
      },
    ]);
  });

  it("names null for what the ledger row has not", async () => {
    const fetcher = answering();
    const hook = createPostTurnHook({ config: () => ({ url: hookUrl }), log: () => {}, fetch: fetcher });

    hook.turnSettled(row({
      cachedInput: undefined, reasoning: undefined, costUsd: null, costSource: undefined, billing: undefined,
      trigger: { kind: "owner" }, outcome: { status: "error", reason: "the run ended without a result" },
    }));
    await settle();

    expect(bodies(fetcher)).toEqual([{
      botId: "b1", threadId: "t1", turnId: "turn-1", runId: null, usageStatus: "complete",
      input: 1200, cachedInput: null, output: 300, reasoning: null, costUsd: null, costSource: null, billing: null,
      model: "claude-sonnet-5", driverKind: "claudeAgent", outcome: { status: "error", reason: "the run ended without a result" },
    }]);
  });

  it("stays silent for a partial or unavailable turn, and while no callback is configured", async () => {
    const fetcher = answering();
    const hook = createPostTurnHook({ config: () => ({ url: hookUrl }), log: () => {}, fetch: fetcher });
    const off = createPostTurnHook({ config: () => undefined, log: () => {}, fetch: fetcher });

    hook.turnSettled(row({ usageStatus: "partial" }));
    hook.turnSettled(row({ threadId: "t2", turnId: "turn-2", usageStatus: "unavailable" }));
    hook.turnSettled(row({ threadId: "t3", turnId: undefined, usageStatus: "complete" }));
    off.turnSettled(row({ threadId: "t4", turnId: "turn-4" }));
    await settle();

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("only logs a callback that throws, refuses or answers an error", async () => {
    const lines: string[] = [];
    const logged = withResolvers<string>();
    const log = (line: string) => { lines.push(line); if (lines.length === 3) logged.resolve(line); };
    const throwing = createPostTurnHook({ config: () => ({ url: hookUrl }), log, fetch: () => { throw new Error("boom"); } });
    const refusing = createPostTurnHook({ config: () => ({ url: hookUrl }), log, fetch: async () => { throw new Error("fetch failed"); } });
    const failing = createPostTurnHook({ config: () => ({ url: hookUrl }), log, fetch: async () => new Response("nope", { status: 500 }) });

    expect(() => throwing.turnSettled(row())).not.toThrow();
    refusing.turnSettled(row({ threadId: "t2", turnId: "turn-2" }));
    failing.turnSettled(row({ threadId: "t3", turnId: "turn-3" }));
    await logged.promise;

    expect(lines).toEqual([
      "post-turn hook: turn turn-1 of t1 failed (boom)",
      "post-turn hook: turn turn-2 of t2 failed (fetch failed)",
      "post-turn hook: turn turn-3 of t3 was answered with 500",
    ]);
  });

  it("gives a callback that never answers its timeout, then logs it", async () => {
    const logged = withResolvers<string>();
    const hanging = vi.fn((_url: Parameters<typeof fetch>[0], init?: RequestInit) => new Promise<Response>((_done, fail) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => fail(signal.reason));
    }));
    const hook = createPostTurnHook({ config: () => ({ url: hookUrl, timeoutMs: 100 }), log: logged.resolve, fetch: hanging });

    hook.turnSettled(row());
    await expect(logged.promise).resolves.toMatch(/^post-turn hook: turn turn-1 of t1 failed \(.+\)$/);
    expect(hanging.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("sends nothing for a row whose ledger write failed", async () => {
    const fetcher = answering();
    const hook = createPostTurnHook({ config: () => ({ url: hookUrl }), log: () => {}, fetch: fetcher });

    hook.settleWhen(Promise.resolve(false), row());
    await hook.drain();

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("drains a callback that is still waiting on its ledger write", async () => {
    const fetcher = answering();
    const landed = withResolvers<boolean>();
    const hook = createPostTurnHook({ config: () => ({ url: hookUrl }), log: () => {}, fetch: fetcher });

    hook.settleWhen(landed.promise, row());
    let drained = false;
    const draining = hook.drain().then(() => { drained = true; });
    await settle();
    expect(drained).toBe(false);

    landed.resolve(true);
    await draining;
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(bodies(fetcher)[0]).toMatchObject({ turnId: "turn-1", input: 1200 });
  });

  it("drains a callback that is still in flight", async () => {
    const answered = withResolvers<Response>();
    const fetcher = vi.fn((_url: Parameters<typeof fetch>[0], _init?: RequestInit) => answered.promise);
    const hook = createPostTurnHook({ config: () => ({ url: hookUrl }), log: () => {}, fetch: fetcher as unknown as typeof fetch });

    hook.turnSettled(row());
    let drained = false;
    const draining = hook.drain().then(() => { drained = true; });
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(drained).toBe(false);

    answered.resolve(new Response(null, { status: 204 }));
    await draining;
    expect(drained).toBe(true);
  });

  it("drains at once when nothing is pending", async () => {
    const hook = createPostTurnHook({ config: () => ({ url: hookUrl }), log: () => {}, fetch: answering() });
    await expect(hook.drain()).resolves.toBeUndefined();
  });
});
