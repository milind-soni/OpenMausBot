import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as procs from "../procs.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { DirectMcpRequestRefused, InProcessMcpClient, tryCreateDirectMcpClient } from "./chat-direct-mcp.ts";
import { mountChatTools } from "./chat-mcp-tools.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startStubHarness() {
  const seen: Array<{ url: string; auth: string | undefined; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk.toString();
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ url: req.url ?? "", auth: req.headers.authorization, body });
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/api/internal/data/mcp") {
      const method = (body as { method?: string })?.method;
      if (method === "tools/list") {
        res.end(JSON.stringify({
          result: {
            tools: [{
              name: "data_sql",
              description: "Run SQL",
              inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
            }],
          },
        }));
        return;
      }
      if (method === "tools/call") {
        res.end(JSON.stringify({ result: { content: [{ type: "text", text: "rows: 42" }] } }));
        return;
      }
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("stub harness did not bind");
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${address.port}`, seen };
}

/** A browser endpoint that never answers a tools/call: says when one arrives and when its caller hangs up. */
async function startHangingBrowser() {
  let received!: () => void, disconnected!: () => void;
  const arrivals: Array<Promise<void>> = [], hangups: Array<Promise<void>> = [];
  const next = () => {
    arrivals.push(new Promise<void>((resolve) => { received = resolve; }));
    hangups.push(new Promise<void>((resolve) => { disconnected = resolve; }));
  };
  next();
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk.toString();
    const done = disconnected;
    res.on("close", () => { if (!res.writableEnded) done(); });
    received();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("stub browser did not bind");
  cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  return {
    env: { OMB_HARNESS_URL: `http://127.0.0.1:${address.port}`, OMB_MCP_TOKEN_BROWSER: "browser-token" },
    /** The next call's arrival and hang-up, in order. */
    call: () => { const pair = { arrived: arrivals.at(-1)!, hungUp: hangups.at(-1)! }; return pair; },
    next,
  };
}

describe("in-process direct MCP transport for built-in proxies", () => {
  it("matches only OpenMausBot's own agents and harnessMcp proxies", () => {
    expect(tryCreateDirectMcpClient({ command: process.execPath, args: [SPAWNED_PROXIES.agents], env: {} }, {})).toBeInstanceOf(InProcessMcpClient);
    for (const kind of ["browser", "computer", "data", "email", "device"]) {
      expect(tryCreateDirectMcpClient({ command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, kind], env: {} }, {})).toBeInstanceOf(InProcessMcpClient);
    }
    expect(tryCreateDirectMcpClient({ command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "unknown"], env: {} }, {})).toBeNull();
    expect(tryCreateDirectMcpClient({ command: "/usr/bin/node", args: [SPAWNED_PROXIES.agents], env: {} }, {})).toBeNull();
    expect(tryCreateDirectMcpClient({ command: process.execPath, args: [SPAWNED_PROXIES.localComputer], env: {} }, {})).toBeNull();
    expect(tryCreateDirectMcpClient({ command: process.execPath, args: ["custom-server.mjs"], env: {} }, {})).toBeNull();
  });

  it("mounts agents and data built-ins with zero child process spawns and executes tools with capability auth", async () => {
    const harness = await startStubHarness();
    const spawnSpy = vi.spyOn(procs, "spawnCli");
    const session = await mountChatTools(
      {
        agents: {
          command: process.execPath,
          args: [SPAWNED_PROXIES.agents],
          env: {
            OMB_HARNESS_URL: harness.url,
            OMB_BOT_ID: "bot-direct",
            OMB_COMMS_TOKEN: "comms-secret-token",
            OMB_AGENTS_TOOL_BRIDGE: "1",
          },
        },
        data: {
          command: process.execPath,
          args: [SPAWNED_PROXIES.harnessMcp, "data"],
          env: {
            OMB_HARNESS_URL: harness.url,
            OMB_MCP_TOKEN_DATA: "data-capability-token",
          },
        },
      },
      new AbortController().signal,
      false,
    );
    cleanups.push(() => session.close());

    // Zero child processes spawned for built-in agents + data!
    expect(spawnSpy).not.toHaveBeenCalled();

    const names = session.definitions.map((d) => d.function.name);
    expect(names).toContain("agents_find_tool");
    expect(names).toContain("agents_use_tool");
    expect(names).toContain("data_data_sql");

    const result = await session.execute("data_data_sql", { query: "SELECT 42" }, new AbortController().signal);
    expect(result).toMatchObject({ ok: true, text: "rows: 42" });
    expect(harness.seen.some((req) => req.url === "/api/internal/data/mcp" && req.auth === "Bearer data-capability-token")).toBe(true);
  });

  it("handles JSON-RPC refusals (keepOnRefusal), pagination, aborts, and timeouts cleanly", async () => {
    let calls = 0;
    const client = new InProcessMcpClient(async (frame) => {
      calls += 1;
      if (frame.method === "initialize") return { jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } };
      if (frame.method === "tools/list") {
        const cursor = (frame.params as { cursor?: string } | undefined)?.cursor;
        if (!cursor) {
          return { jsonrpc: "2.0", id: frame.id, result: { tools: [{ name: "a", inputSchema: { type: "object" } }], nextCursor: "p2" } };
        }
        return { jsonrpc: "2.0", id: frame.id, result: { tools: [{ name: "b", inputSchema: { type: "object" } }] } };
      }
      if (frame.method === "tools/call") {
        const name = (frame.params as { name?: string })?.name;
        if (name === "refuse") return { jsonrpc: "2.0", id: frame.id, error: { code: -32602, message: "bad" } };
        if (name === "slow") return await new Promise(() => {});
        return { jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: "ok" }] } };
      }
      return undefined;
    });

    const controller = new AbortController();
    const listed = await client.tools(controller.signal);
    expect(listed.map((t) => (t as { name: string }).name)).toEqual(["a", "b"]);

    // keepOnRefusal keeps the client open for subsequent calls.
    await expect(client.call("tools/call", { name: "refuse" }, controller.signal, 1_000, true)).rejects.toBeInstanceOf(DirectMcpRequestRefused);
    expect(await client.call("tools/call", { name: "ok" }, controller.signal, 1_000, true)).toEqual({ content: [{ type: "text", text: "ok" }] });

    // Timeout with keepOnTimeout=true leaves client open.
    await expect(client.call("tools/call", { name: "slow" }, controller.signal, 15, true, undefined, true)).rejects.toThrow("MCP request timed out");
    expect(await client.call("tools/call", { name: "ok" }, controller.signal, 1_000, true)).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(calls).toBeGreaterThanOrEqual(6);
    await client.close();
  });

  it("ends the browser request when the call is cancelled or the client closes, so the endpoint stops the action", async () => {
    const browser = await startHangingBrowser();
    const client = tryCreateDirectMcpClient({ command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "browser"], env: {} }, browser.env);
    expect(client).toBeInstanceOf(InProcessMcpClient);
    // Stop: the call's own signal.
    const stop = new AbortController();
    const first = browser.call();
    const stopped = client!.call("tools/call", { name: "agent_browser_click", arguments: {} }, stop.signal, 60_000, false, undefined, true);
    await first.arrived;
    stop.abort();
    await expect(stopped).rejects.toThrow("MCP operation cancelled");
    await first.hungUp;
    // The turn ending: closing the client ends every call still running.
    const other = tryCreateDirectMcpClient({ command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "browser"], env: {} }, browser.env)!;
    browser.next();
    const second = browser.call();
    const running = other.call("tools/call", { name: "agent_browser_open", arguments: {} }, new AbortController().signal, 60_000, false, undefined, true);
    await second.arrived;
    await other.close();
    await expect(running).rejects.toThrow("MCP operation cancelled");
    await second.hungUp;
    // A read kept running past its own timeout still ends when the client closes.
    const kept = tryCreateDirectMcpClient({ command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "browser"], env: {} }, browser.env)!;
    browser.next();
    const third = browser.call();
    await expect(kept.call("tools/call", { name: "agent_browser_snapshot", arguments: {} }, new AbortController().signal, 1, false, undefined, true)).rejects.toThrow("MCP request timed out");
    await third.arrived;
    await kept.close();
    await third.hungUp;
  });

  it("keeps an optional in-process built-in MCP server open after a JSON-RPC refusal", async () => {
    let calls = 0;
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk.toString();
      const body = raw ? JSON.parse(raw) as { method?: string } : {};
      res.writeHead(200, { "content-type": "application/json" });
      if (body.method === "tools/list") {
        res.end(JSON.stringify({ result: { tools: [{ name: "data_sql", description: "Run SQL", inputSchema: { type: "object", properties: { query: { type: "string" } } } }] } }));
        return;
      }
      if (body.method === "tools/call") {
        calls += 1;
        res.end(calls === 1
          ? JSON.stringify({ error: { code: -32602, message: "bad query" } })
          : JSON.stringify({ result: { content: [{ type: "text", text: "rows: 7" }] } }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const session = await mountChatTools(
      {
        data: {
          command: process.execPath,
          args: [SPAWNED_PROXIES.harnessMcp, "data"],
          env: { OMB_HARNESS_URL: `http://127.0.0.1:${port}`, OMB_MCP_TOKEN_DATA: "data-token" },
        },
      },
      new AbortController().signal,
      false,
    );
    cleanups.push(() => session.close());

    const first = await session.execute("data_data_sql", { query: "BAD" }, new AbortController().signal);
    expect(first.ok).toBe(false);
    expect(first.text).not.toContain("stopped for the rest of this turn");
    const second = await session.execute("data_data_sql", { query: "SELECT 7" }, new AbortController().signal);
    expect(second).toMatchObject({ ok: true, text: "rows: 7" });
  });
});
