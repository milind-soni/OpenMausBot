import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";

import type { McpServerSpec, RemoteMcpSpec } from "./contracts.ts";
import { RemoteMcpClient } from "./mcp-http.ts";
import { PASS } from "./routes/pass.ts";
import { startFakeHttpMcp, type FakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { createTurnMcpBroker, TURN_MCP_BROKER_PATH, type TurnMcpBrokerTurn } from "./turn-mcp-broker.ts";

const TURN: TurnMcpBrokerTurn = { botId: "bot-1", threadId: "thread-1" };
const AUTH = { Authorization: "Bearer upstream-secret" };
const GATEWAY = { "CF-Access-Client-Id": "id-12345678", "CF-Access-Client-Secret": "secret-abcdef123456" };

describe("server-side turn MCP broker", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function routeServer(broker: ReturnType<typeof createTurnMcpBroker>) {
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      void broker.route({ req, res, method: req.method ?? "GET", path: url.pathname, url }).then((answer) => {
        if (answer === PASS) res.writeHead(404).end();
      }).catch(() => { res.destroy(); });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("turn broker fixture did not bind");
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return `http://127.0.0.1:${address.port}`;
  }

  async function upstream(options: Parameters<typeof startFakeHttpMcp>[0] = {}) {
    const server = await startFakeHttpMcp(options);
    const close = server.close.bind(server);
    let closed = false;
    server.close = async () => {
      if (closed) return;
      closed = true;
      await close();
    };
    cleanups.push(() => server.close());
    return server;
  }

  function custom(gateway: FakeHttpMcp, headers: Record<string, string> = { ...AUTH, ...GATEWAY }): Record<string, McpServerSpec> {
    return {
      linear: { type: "http", url: gateway.url, headers },
      notes: { command: "notes-mcp", args: [], env: { NOTES_KEY: "stdio-secret" } },
    };
  }

  const mcp = (body: Record<string, unknown>) => ({
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  });

  it("points URL servers at the server broker and strips their secret headers", async () => {
    const gateway = await upstream();
    const broker = createTurnMcpBroker();
    const origin = await routeServer(broker);
    const mounted = broker.mount(custom(gateway), TURN, { origin });

    const linear = mounted.servers.linear as RemoteMcpSpec;
    expect(mounted.token).toMatch(/^omb_tm_[a-f0-9]{48}$/);
    expect(linear.type).toBe("http");
    expect(linear.headers).toEqual({});
    expect(linear.url).toBe(`${origin}${TURN_MCP_BROKER_PATH}/${mounted.token}/mcp-linear`);
    expect(mounted.servers.notes).toEqual({ command: "notes-mcp", args: [], env: { NOTES_KEY: "stdio-secret" } });
    const shown = JSON.stringify(mounted.servers);
    expect(shown).not.toContain("upstream-secret");
    expect(shown).not.toContain("id-12345678");
    expect(shown).not.toContain("secret-abcdef123456");
  });

  it("forwards real headers and strips credentials the engine supplies", async () => {
    const gateway = await upstream({
      exactPath: true,
      requireHeader: { name: "authorization", value: AUTH.Authorization },
      requireHeaders: GATEWAY,
      tools: [{ name: "lookup_order" }],
    });
    const broker = createTurnMcpBroker();
    const origin = await routeServer(broker);
    const mounted = broker.mount(custom(gateway), TURN, { origin });
    const linear = mounted.servers.linear as RemoteMcpSpec;

    const client = new RemoteMcpClient(linear);
    const signal = AbortSignal.timeout(10_000);
    try {
      await client.initialize("engine", signal);
      await expect(client.request("tools/list", {}, signal)).resolves.toMatchObject({ tools: [{ name: "lookup_order" }] });
      await expect(client.request("tools/call", { name: "lookup_order", arguments: { id: "1042" } }, signal))
        .resolves.toEqual({ content: [{ type: "text", text: "remote execution recorded" }] });
    } finally {
      await client.close();
    }

    const response = await fetch(linear.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: "Bearer client-guess",
        "x-api-key": "client-guess-key",
        cookie: "session=client-cookie",
        "x-trace": "keep-me",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "forged", method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(200);
    const seen = gateway.seenHeaders.at(-1)!;
    expect(seen.authorization).toBe(AUTH.Authorization);
    expect(seen["cf-access-client-id"]).toBe(GATEWAY["CF-Access-Client-Id"]);
    expect(seen["cf-access-client-secret"]).toBe(GATEWAY["CF-Access-Client-Secret"]);
    expect(seen["x-api-key"]).toBeUndefined();
    expect(seen.cookie).toBeUndefined();
    expect(seen["x-trace"]).toBe("keep-me");
    expect(gateway.seenPaths.every((path) => path === "/mcp")).toBe(true);
    expect(gateway.calls).toContainEqual({ name: "lookup_order", arguments: { id: "1042" } });
  });

  it("reuses a conversation's token across turns and header refreshes, rotates it when servers change, and refuses malformed, ungranted, revoked and expired tokens", async () => {
    let clock = 1_000_000;
    const gateway = await upstream();
    const broker = createTurnMcpBroker({ now: () => clock, ttlMs: 60_000 });
    const origin = await routeServer(broker);
    const first = broker.mount(custom(gateway), TURN, { origin });
    const again = broker.mount(custom(gateway), TURN, { origin });
    expect(again.token).toBe(first.token);
    expect((again.servers.linear as RemoteMcpSpec).url).toBe((first.servers.linear as RemoteMcpSpec).url);

    const refreshed = broker.mount(custom(gateway, { Authorization: "Bearer rotated" }), TURN, { origin });
    expect(refreshed.token).toBe(first.token);
    const refreshedUrl = (refreshed.servers.linear as RemoteMcpSpec).url;
    expect((await fetch(refreshedUrl, mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).status).toBe(200);
    expect(gateway.seenHeaders.at(-1)?.authorization).toBe("Bearer rotated");

    const changed = broker.mount({ ...custom(gateway), other: { type: "http", url: gateway.url, headers: AUTH } }, TURN, { origin });
    expect(changed.token).not.toBe(first.token);
    expect((await fetch(refreshedUrl, mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).status).toBe(401);

    const linearUrl = (changed.servers.linear as RemoteMcpSpec).url;
    const notGranted = linearUrl.replace("/mcp-linear", "/mcp-not-granted");
    const unknown = linearUrl.replace(changed.token!, `omb_tm_${"0".repeat(48)}`);
    const malformed = linearUrl.replace(changed.token!, "not-a-token");
    const seenBeforeInvalid = gateway.seenHeaders.length;
    expect(await (await fetch(unknown, mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }))).json()).toEqual({ error: "unknown_token" });
    expect((await fetch(malformed, mcp({ jsonrpc: "2.0", id: 3, method: "tools/list" }))).status).toBe(401);
    const denied = await fetch(notGranted, mcp({ jsonrpc: "2.0", id: 4, method: "tools/list" }));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "not_granted" });
    expect(gateway.seenHeaders).toHaveLength(seenBeforeInvalid);

    broker.revoke(TURN);
    expect((await fetch(linearUrl, mcp({ jsonrpc: "2.0", id: 5, method: "tools/list" }))).status).toBe(401);

    const fresh = broker.mount(custom(gateway), TURN, { origin });
    clock += 60_001;
    const expired = await fetch((fresh.servers.linear as RemoteMcpSpec).url, mcp({ jsonrpc: "2.0", id: 6, method: "tools/list" }));
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: "expired_token" });
    expect(broker.mount(custom(gateway), TURN, { origin }).token).not.toBe(fresh.token);
  });

  it("forces a fresh token after an engine reports a server failed, and revokes one when its saved config changes", async () => {
    const gateway = await upstream();
    const broker = createTurnMcpBroker();
    const origin = await routeServer(broker);
    const first = broker.mount(custom(gateway), TURN, { origin });
    const linearUrl = (first.servers.linear as RemoteMcpSpec).url;
    expect(broker.retry(TURN, ["linear", "notes"])).toEqual(["linear"]);
    const retried = broker.mount(custom(gateway), TURN, { origin });
    expect(retried.token).not.toBe(first.token);
    expect((await fetch(linearUrl, mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).status).toBe(401);

    broker.revokeChangedServers({ linear: { url: gateway.url } }, { linear: { url: gateway.url } });
    expect((await fetch((retried.servers.linear as RemoteMcpSpec).url, mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }))).status).toBe(200);
    broker.revokeChangedServers({ linear: { url: gateway.url } }, { linear: { url: gateway.url, headers: { Authorization: "Bearer rotated" } } });
    expect((await fetch((retried.servers.linear as RemoteMcpSpec).url, mcp({ jsonrpc: "2.0", id: 3, method: "tools/list" }))).status).toBe(401);
  });

  it("keeps the broker's sign-in refusal wording when an upstream refuses a tool call with 401", async () => {
    const gateway = await upstream({
      guard: "listed-tools",
      acceptBearer: () => false,
      tools: [{ name: "lookup_order" }],
    });
    const broker = createTurnMcpBroker();
    const origin = await routeServer(broker);
    const mounted = broker.mount({
      linear: { type: "http", url: gateway.url, headers: { Authorization: "Bearer stale-key" } },
    }, TURN, { origin });
    const client = new RemoteMcpClient(mounted.servers.linear as RemoteMcpSpec);
    const signal = AbortSignal.timeout(10_000);
    try {
      await client.initialize("engine", signal);
      await client.request("tools/list", {}, signal);
      const refused = await client.request("tools/call", { name: "lookup_order", arguments: {} }, signal) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain('The MCP server "linear" refused the sign-in or key it was sent');
      expect(refused.content[0]!.text).not.toContain("stale-key");
    } finally {
      await client.close();
    }
    expect(gateway.calls).toEqual([]);
  });

  it("routes a legacy SSE MCP server through the same server broker", async () => {
    const gateway = await upstream({
      transport: "sse",
      requireHeader: { name: "authorization", value: "Bearer sse-secret" },
      tools: [{ name: "lookup_order" }],
    });
    const broker = createTurnMcpBroker();
    const origin = await routeServer(broker);
    const mounted = broker.mount({
      sse: { type: "sse", url: gateway.url, headers: { Authorization: "Bearer sse-secret" } },
    }, TURN, { origin });
    const spec = mounted.servers.sse as RemoteMcpSpec;
    expect(spec.type).toBe("sse");
    expect(spec.headers).toEqual({});
    const client = new RemoteMcpClient(spec);
    const signal = AbortSignal.timeout(10_000);
    try {
      await client.initialize("engine", signal);
      await expect(client.request("tools/list", {}, signal)).resolves.toMatchObject({ tools: [{ name: "lookup_order" }] });
    } finally {
      await client.close();
    }
    expect(gateway.seenHeaders.some((headers) => headers.authorization === "Bearer sse-secret")).toBe(true);
  });

  it("answers 502 when the fixed upstream cannot be reached", async () => {
    const gateway = await upstream();
    const broker = createTurnMcpBroker();
    const origin = await routeServer(broker);
    const mounted = broker.mount(custom(gateway), TURN, { origin });
    await gateway.close();
    const response = await fetch((mounted.servers.linear as RemoteMcpSpec).url, mcp({ jsonrpc: "2.0", id: 1, method: "initialize" }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "upstream_unreachable" });
  });

  it("rejects a mount without a reachable origin or a valid turn", () => {
    const broker = createTurnMcpBroker();
    const gateway = { url: "http://127.0.0.1:1/mcp" } as FakeHttpMcp;
    expect(() => broker.mount(custom(gateway), TURN)).toThrow(/origin/i);
    expect(() => broker.mount(custom(gateway), { botId: "", threadId: "t" }, { origin: "https://cloud.example.test" })).toThrow(/bot and conversation/i);
    expect(() => broker.mount(custom(gateway), TURN, { origin: "http://cloud.example.test" })).toThrow(/HTTPS or loopback/i);
  });
});
