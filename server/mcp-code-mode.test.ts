import { describe, expect, it, vi } from "vitest";

import { runMcpCode, type McpCodeDeps } from "./mcp-code-mode.ts";

function deps(): McpCodeDeps {
  return {
    listServers: async () => ["inventory"],
    searchTools: async () => [{ name: "items" }],
    callTool: async (_server, tool, args) => tool === "items" ? [1, 2, 3, 4] : args,
  };
}

describe("runMcpCode", () => {
  it("chains asynchronous calls and aggregates results", async () => {
    const result = await runMcpCode(`
      const servers = await mcp.listServers();
      const found = await mcp.searchTools("items");
      const items = await mcp.call(servers[0], found[0].name, {});
      let total = 0;
      for (const item of items) if (item % 2 === 0) total += item;
      return total;
    `, deps());
    expect(result).toEqual({ output: "6", truncated: false });
  });

  it("supports tools proxy calls", async () => {
    expect(await runMcpCode('return await tools.inventory.echo({value: 42});', deps()))
      .toEqual({ output: '{"value":42}', truncated: false });
  });

  it("interrupts an infinite loop", async () => {
    await expect(runMcpCode("while (true) {}", deps(), { timeoutMs: 150 })).rejects.toThrow("timed out");
  });

  it("times out while a tool is pending", async () => {
    await expect(runMcpCode('await mcp.call("s", "t", {});', {
      ...deps(), callTool: () => new Promise(() => {}),
    }, { timeoutMs: 100 })).rejects.toThrow("timed out");
  });

  it("cancels a pending tool and passes it an aborted signal", async () => {
    const controller = new AbortController();
    let toolSignal: AbortSignal | undefined;
    const execution = runMcpCode('await mcp.call("s", "t", {});', {
      ...deps(), callTool: (_server, _tool, _args, signal) => {
        toolSignal = signal;
        controller.abort();
        return new Promise(() => {});
      },
    }, { signal: controller.signal });
    await expect(execution).rejects.toThrow("cancelled");
    expect(toolSignal?.aborted).toBe(true);
  });

  it("does not start queued calls after a script times out", async () => {
    const callTool = vi.fn(async () => 1);
    await expect(runMcpCode('mcp.call("s", "t", {}); while (true) {}', { ...deps(), callTool },
      { timeoutMs: 100 })).rejects.toThrow("timed out");
    await Promise.resolve();
    expect(callTool).not.toHaveBeenCalled();
  });

  it("limits memory", async () => {
    await expect(runMcpCode('const a = []; while (true) a.push("x".repeat(10000));', deps(),
      { memoryLimitBytes: 2 * 1024 * 1024, timeoutMs: 10_000 })).rejects.toThrow("out of memory");
  });

  it("does not expose host capabilities", async () => {
    const result = await runMcpCode(`
      const escape = ({}).constructor.constructor("return typeof process")();
      return [typeof process, typeof require, typeof fetch, escape];
    `, deps());
    expect(JSON.parse(result.output)).toEqual(["undefined", "undefined", "undefined", "undefined"]);
  });

  it("rejects calls over the limit", async () => {
    const callTool = vi.fn(async () => 1);
    await expect(runMcpCode('await mcp.call("s", "t", {}); await mcp.call("s", "t", {});',
      { ...deps(), callTool }, { maxCalls: 1 })).rejects.toThrow("call limit");
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("truncates results", async () => {
    const result = await runMcpCode('return "x".repeat(100);', deps(), { maxOutputBytes: 16 });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(16);
  });

  it("propagates tool failures", async () => {
    await expect(runMcpCode('return await mcp.call("s", "t", {});', {
      ...deps(), callTool: async () => { throw new Error("permission denied"); },
    })).rejects.toThrow("permission denied");
  });
});
