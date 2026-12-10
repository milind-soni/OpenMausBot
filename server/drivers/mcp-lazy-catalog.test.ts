import { describe, expect, it, vi } from "vitest";

import type { ChatMcpTransport } from "./chat-direct-mcp.ts";
import { lazyCatalogKey, LazyMcpTransport, McpLazyCatalog } from "./mcp-lazy-catalog.ts";

describe("mcp-lazy-catalog", () => {
  it("ignores ephemeral token/secret env keys in cache keys while distinguishing stable config", () => {
    const a = lazyCatalogKey("composio", { command: "node", args: ["proxy.js"], env: { OMB_TOKEN: "t1", OMB_PROFILE: "std" } });
    const b = lazyCatalogKey("composio", { command: "node", args: ["proxy.js"], env: { OMB_TOKEN: "t2", OMB_PROFILE: "std" } });
    const c = lazyCatalogKey("composio", { command: "node", args: ["proxy.js"], env: { OMB_TOKEN: "t2", OMB_PROFILE: "compact" } });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("enforces TTL expiry and LRU eviction", () => {
    let clock = 1_000;
    const cache = new McpLazyCatalog({ maxEntries: 2, ttlMs: 500, now: () => clock });
    cache.set("k1", [{ name: "t1" }]);
    cache.set("k2", [{ name: "t2" }]);
    expect(cache.get("k1")).toEqual([{ name: "t1" }]); // refreshes k1
    cache.set("k3", [{ name: "t3" }]); // evicts k2
    expect(cache.get("k2")).toBeUndefined();
    expect(cache.get("k1")).toEqual([{ name: "t1" }]);
    clock += 600;
    expect(cache.get("k1")).toBeUndefined();
  });

  it("defers spawning until first call() and invalidates cache on failure", async () => {
    const closeSpy = vi.fn(async () => {});
    const toolsSpy = vi.fn(async () => [{ name: "run" }]);
    const callSpy = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));
    const spawnSpy = vi.fn((): ChatMcpTransport => ({
      tools: toolsSpy,
      call: callSpy,
      close: closeSpy,
    }));
    const invalidateSpy = vi.fn();

    const lazy = new LazyMcpTransport({
      cachedTools: [{ name: "run", inputSchema: { type: "object" } }],
      spawn: spawnSpy,
      startupMs: 5_000,
      onInvalidate: invalidateSpy,
    });

    const signal = new AbortController().signal;
    expect(await lazy.tools(signal)).toHaveLength(1);
    expect(lazy.spawned).toBe(false);
    expect(spawnSpy).not.toHaveBeenCalled();

    // First call spawns and initializes once; second call reuses the live transport.
    expect(await lazy.call("tools/call", { name: "run" }, signal, 5_000)).toEqual({ content: [{ type: "text", text: "ran" }] });
    expect(lazy.spawned).toBe(true);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(toolsSpy).toHaveBeenCalledTimes(1);
    await lazy.call("tools/call", { name: "run" }, signal, 5_000);
    expect(spawnSpy).toHaveBeenCalledTimes(1);

    // Call failure invalidates the cache.
    callSpy.mockRejectedValueOnce(new Error("boom"));
    await expect(lazy.call("tools/call", { name: "run" }, signal, 5_000)).rejects.toThrow("boom");
    expect(invalidateSpy).toHaveBeenCalledTimes(1);

    await lazy.close();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
