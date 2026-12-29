import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { McpHttpError, McpRpcError, RemoteMcpClient, bypassesProxy, plainHttpProxyFetch } from "./mcp-http.ts";
import { startFakeHttpMcp, type FakeHttpMcp } from "./testing/fake-http-mcp-server.ts";

let fake: FakeHttpMcp | undefined;
let client: RemoteMcpClient | undefined;
afterEach(async () => {
  await client?.close(); client = undefined;
  await fake?.close(); fake = undefined;
});

describe("request cancellation", () => {
  it.each(["initialize", "tools/list", "tools/call"])("cancels an HTTP wait for %s with only eligible notifications", async (method) => {
    const frames: unknown[] = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, { fetch: async (_url, init) => {
      const frame = JSON.parse(String(init?.body));
      frames.push(frame);
      if (frame.method === "notifications/cancelled") return new Response(null, { status: 202 });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("cancelled locally")), { once: true });
      });
    } });
    const controller = new AbortController();
    const request = client.request(method, {}, controller.signal);
    controller.abort();
    await expect(request).rejects.toThrow("cancelled locally");
    expect(frames).toEqual([
      { jsonrpc: "2.0", method, id: 1, params: {} },
      ...(method === "initialize" ? [] : [{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1, reason: "Request cancelled" } }]),
    ]);
  });
});

describe("a server's own requests to the client", () => {
  it("does not charge earlier SSE replies against a later request's byte limit", async () => {
    fake = await startFakeHttpMcp({ transport: "sse", tools: [{ name: "still_available" }] });
    client = new RemoteMcpClient({ type: "sse", url: fake.url, headers: {} }, { maxBytes: 512 });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    for (let i = 0; i < 20; i++) {
      await expect(client.request("tools/list", {}, AbortSignal.timeout(1_000))).resolves.toEqual({ tools: [{ name: "still_available" }] });
    }
    expect(fake.toolsLists).toBe(20);
  });

  it("keeps the shared SSE stream alive after the opening request's signal expires", async () => {
    fake = await startFakeHttpMcp({ transport: "sse", tools: [{ name: "still_available" }] });
    let streamSignal: AbortSignal | null | undefined;
    client = new RemoteMcpClient({ type: "sse", url: fake.url, headers: {} }, { fetch: (url, init) => {
      if (init?.method === "GET") streamSignal = init.signal;
      return fetch(url, init);
    } });
    const opening = new AbortController();
    await client.initialize("fixture", opening.signal);
    opening.abort();
    await expect(client.request("tools/list", {}, AbortSignal.timeout(1_000))).resolves.toEqual({ tools: [{ name: "still_available" }] });
    expect(streamSignal?.aborted).toBe(false);
    await client.close();
    expect(streamSignal?.aborted).toBe(true);
  });

  it("still aborts an SSE connection before the endpoint arrives", async () => {
    let streamSignal: AbortSignal | null | undefined;
    client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, { fetch: async (_url, init) => {
      streamSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        streamSignal?.addEventListener("abort", () => reject(new Error("opening cancelled")), { once: true });
      });
    } });
    const opening = new AbortController();
    const reply = client.request("initialize", {}, opening.signal);
    opening.abort();
    await expect(reply).rejects.toThrow("aborted");
    expect(streamSignal?.aborted).toBe(true);
  });

  it("finds a JSON batch response after a server request with the same ID, including a null result", async () => {
    const replies: unknown[] = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, { fetch: async (_url, init) => {
      const frame = JSON.parse(String(init?.body)) as { id?: number; method?: string };
      if (frame.method) return new Response(JSON.stringify([
        { jsonrpc: "2.0", id: frame.id, method: "ping" },
        { jsonrpc: "2.0", id: frame.id, result: null },
      ]), { headers: { "content-type": "application/json" } });
      replies.push(frame);
      return new Response(null, { status: 202 });
    } });
    await expect(client.request("tools/list", {}, AbortSignal.timeout(1_000))).resolves.toBeNull();
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  });

  it.each(["http", "sse"] as const)("do not complete a client request with the same numeric ID over %s", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "ask_first" }], askOnCall: "ping", askId: 2 });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    const result = await client.request("tools/call", { name: "ask_first", arguments: {} }, AbortSignal.timeout(5_000));
    expect(result).toEqual({ content: [{ type: "text", text: "remote execution recorded" }] });
    expect(fake.replies).toEqual([{ jsonrpc: "2.0", id: 2, result: {} }]);
  });

  it.each(["http", "sse"] as const)("are refused at once over %s, so the call they interrupt still finishes", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "ask_first", inputSchema: { type: "object" } }], askOnCall: "elicitation/create" });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    // without an answer the server holds the result until this deadline
    const result = await client.request("tools/call", { name: "ask_first", arguments: {} }, AbortSignal.timeout(5_000));
    expect(result).toEqual({ content: [{ type: "text", text: "remote execution recorded" }] });
    expect(fake.replies).toEqual([{ jsonrpc: "2.0", id: "server-ask-1", error: { code: -32601, message: "Method not supported by this client" } }]);
  });

  it.each(["http", "sse"] as const)("include a ping, which gets its empty answer over %s", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "ask_first", inputSchema: { type: "object" } }], askOnCall: "ping" });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    await client.request("tools/call", { name: "ask_first", arguments: {} }, AbortSignal.timeout(5_000));
    expect(fake.replies).toEqual([{ jsonrpc: "2.0", id: "server-ask-1", result: {} }]);
  });
});

describe("a server's JSON-RPC error", () => {
  it.each(["http", "sse"] as const)("keeps its code and words over %s, apart from transport failures", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "report" }], callError: () => ({ code: -32602, message: "Missing required parameter 'campaignId'" }) });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    const failure = await client.request("tools/call", { name: "report", arguments: {} }, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpRpcError);
    expect(failure).toMatchObject({ kind: "protocol", code: -32602, detail: "Missing required parameter 'campaignId'" });
  });
});

describe("the protocol version the server answers with", () => {
  it.each([
    { echo: "2026-07-28", wire: "2025-11-25" },
    { echo: "2025-11-25", wire: "2025-11-25" },
    { echo: "2025-06-18", wire: "2025-06-18" },
    { echo: "2024-11-05", wire: "2024-11-05" },
  ])("puts $wire, not the echoed $echo, on later requests", async ({ echo, wire }) => {
    fake = await startFakeHttpMcp({ tools: [{ name: "still_available" }], protocolVersion: echo });
    client = new RemoteMcpClient({ type: "http", url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    await client.request("tools/list", {}, AbortSignal.timeout(5_000));
    const initialized = fake.requests.findIndex((request) => request.method === "initialize");
    expect(initialized).toBeGreaterThanOrEqual(0);
    for (const headers of fake.seenHeaders.slice(initialized + 1)) expect(headers["mcp-protocol-version"]).toBe(wire);
  });

  it("is on every message after initialize over SSE too", async () => {
    fake = await startFakeHttpMcp({ transport: "sse" });
    client = new RemoteMcpClient({ type: "sse", url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    await client.request("tools/list", {}, AbortSignal.timeout(5_000));
    // the stream's GET, initialize, notifications/initialized, tools/list
    expect(fake.seenHeaders.map((headers) => headers["mcp-protocol-version"])).toEqual([undefined, undefined, "2025-06-18", "2025-06-18"]);
  });
});

describe("HTTP error response details", () => {
  it("extracts bounded JSON-RPC error message and supported versions on HTTP 400", async () => {
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-11-25", "2026-07-28"] } },
      }), { status: 400, headers: { "content-type": "application/json; charset=utf-8" } }),
    });
    const failure = await client.request("tools/list", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpHttpError);
    expect(failure).toMatchObject({
      kind: "status",
      status: 400,
      responseDetail: "Unsupported protocol version (supported: 2025-11-25, 2026-07-28)",
    });
  });

  it("extracts JSON error detail when opening an SSE stream fails with HTTP 400", async () => {
    client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, {
      fetch: async () => new Response(JSON.stringify({ error: "invalid_request", error_description: "Session expired" }), {
        status: 400,
        headers: { "content-type": "application/problem+json" },
      }),
    });
    const failure = await client.request("initialize", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpHttpError);
    expect(failure).toMatchObject({ kind: "status", status: 400, responseDetail: "Session expired" });
  });

  it("ignores non-JSON error bodies and oversized JSON error responses", async () => {
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response("<html>Bad Request</html>", { status: 400, headers: { "content-type": "text/html" } }),
    });
    const htmlFailure = await client.request("tools/list", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(htmlFailure).toBeInstanceOf(McpHttpError);
    expect((htmlFailure as McpHttpError).responseDetail).toBeUndefined();

    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response(JSON.stringify({ message: "x".repeat(6_000) }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    });
    const bigFailure = await client.request("tools/list", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(bigFailure).toBeInstanceOf(McpHttpError);
    expect(bigFailure).toMatchObject({ kind: "status", status: 400 });
    expect((bigFailure as McpHttpError).responseDetail).toBeUndefined();
  });

  it("keeps JSON error detail past 300 chars unclipped for downstream redaction", async () => {
    const full = `${"prefix ".repeat(48)}secret-crossing-boundary`;
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response(JSON.stringify({ message: full }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    });
    const failure = await client.request("tools/list", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpHttpError);
    expect((failure as McpHttpError).responseDetail).toBe(full.trim());
  });

  it("bounds non-OK JSON diagnostic reads with a deadline and preserves status and challenge", async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{\"message\":\"partial"));
      },
    });
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response(stalled, {
        status: 400,
        headers: { "content-type": "application/json", "www-authenticate": "Bearer realm=\"mcp\"" },
      }),
    });
    const started = Date.now();
    const failure = await client.request("tools/call", { name: "x" }, AbortSignal.timeout(10_000)).catch((error: unknown) => error);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(failure).toBeInstanceOf(McpHttpError);
    expect(failure).toMatchObject({
      kind: "status",
      status: 400,
      wwwAuthenticate: "Bearer realm=\"mcp\"",
      responseDetail: undefined,
    });
  });

  it("preserves internal whitespace in raw responseDetail so multi-space secrets can be redacted before compaction", async () => {
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response(JSON.stringify({ message: "Bad\n  secret  token" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    });
    const failure = await client.request("tools/list", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpHttpError);
    expect((failure as McpHttpError).responseDetail).toBe("Bad\n  secret  token");
  });
});

describe("which plain http requests go through HTTP_PROXY", () => {
  it("skips loopback and NO_PROXY hosts the way curl does", () => {
    const at = (url: string, list = "") => bypassesProxy(new URL(url), list);
    for (const url of ["http://localhost:3000/mcp", "http://127.0.0.1/mcp", "http://127.8.0.1/mcp", "http://[::1]:8080/mcp", "http://app.localhost/mcp"]) expect(at(url)).toBe(true);
    expect(at("http://mcp.corp.internal/mcp")).toBe(false);
    expect(at("http://mcp.corp.internal/mcp", "corp.internal")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", ".corp.internal")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", "*.corp.internal")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", "*")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", "other.internal, ,corp.internal:8080")).toBe(false);
    expect(at("http://mcp.corp.internal:8080/mcp", "corp.internal:8080")).toBe(true);
    expect(at("http://notcorp.internal/mcp", "corp.internal")).toBe(false);
    expect(at("http://[fd00::1]/mcp", "[fd00::1]")).toBe(true);
  });

  it("is only set up when an HTTP proxy is", () => {
    expect(plainHttpProxyFetch({})).toBeUndefined();
    expect(plainHttpProxyFetch({ HTTPS_PROXY: "http://proxy.example.test:3128" })).toBeUndefined();
    expect(plainHttpProxyFetch({ HTTP_PROXY: "proxy.example.test:3128" })).toBeTypeOf("function");
  });

  it("leaves https and exempt requests to fetch", async () => {
    const seen: string[] = [];
    const fallback = (async (input: string | URL | Request) => { seen.push(String(input)); return new Response("{}"); }) as typeof fetch;
    const viaProxy = plainHttpProxyFetch({ HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "corp.internal" }, fallback)!;
    await viaProxy("https://mcp.example.test/mcp");
    await viaProxy("http://mcp.corp.internal/mcp");
    await viaProxy("http://127.0.0.1:4000/mcp");
    expect(seen).toEqual(["https://mcp.example.test/mcp", "http://mcp.corp.internal/mcp", "http://127.0.0.1:4000/mcp"]);
  });

  it("sends the proxy its login decoded, with a % that starts no escape kept as typed", async () => {
    const received: Array<string | undefined> = [];
    const proxy = createServer((req, res) => { received.push(req.headers["proxy-authorization"]); res.end(); });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const at = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      for (const login of ["user:pa%ss", "100%user:pa%25ss", "us%40er:p"]) {
        await (await plainHttpProxyFetch({ HTTP_PROXY: `http://${login}@${at}` })!("http://mcp.example.test/mcp")).text();
      }
      const basic = (login: string) => `Basic ${Buffer.from(login).toString("base64")}`;
      expect(received).toEqual([basic("user:pa%ss"), basic("100%user:pa%ss"), basic("us@er:p")]);
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});

describe("remote MCP 2026-07-28", () => {
  const MODERN = "2026-07-28";
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const metaOf = (request: Record<string, unknown> | undefined): Record<string, unknown> => {
    const params = request?.params;
    return (params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>)._meta : undefined) as Record<string, unknown>;
  };

  it("discovers 2026-07-28 first, stays stateless, and never sends initialize or notifications", async () => {
    fake = await startFakeHttpMcp({
      modern: true,
      tools: [{ name: "read_notes", inputSchema: { type: "object" } }],
      instructions: "Use these tools carefully.",
      serverTitle: "Modern fixture",
    });
    client = new RemoteMcpClient({
      type: "http", url: fake.url,
      headers: {
        "x-fixture": "yes", "mcp-session-id": "stale", "mcp-method": "stale", "mcp-param-stale": "old",
      },
    });
    const result = await client.initialize("OpenMausBot modern", AbortSignal.timeout(5_000));
    expect(result).toEqual({
      protocolVersion: MODERN,
      capabilities: { tools: {} },
      serverInfo: { name: "fake-http-mcp", version: "1", title: "Modern fixture" },
      instructions: "Use these tools carefully.",
    });
    expect(fake.requests.map((request) => request.method)).toEqual(["server/discover"]);
    expect(fake.initializes).toEqual([]);
    expect(metaOf(fake.requests[0])).toEqual({
      "io.modelcontextprotocol/protocolVersion": MODERN,
      "io.modelcontextprotocol/clientInfo": { name: "OpenMausBot modern", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    });
    expect(fake.seenHeaders[0]?.["mcp-protocol-version"]).toBe(MODERN);
    expect(fake.seenHeaders[0]?.["mcp-method"]).toBe("server/discover");
    expect(fake.seenHeaders[0]?.["mcp-session-id"]).toBeUndefined();
    expect(fake.seenHeaders[0]?.["mcp-param-stale"]).toBeUndefined();
    expect(fake.seenHeaders[0]?.["x-fixture"]).toBe("yes");

    await expect(client.request("tools/list", {}, AbortSignal.timeout(5_000))).resolves.toEqual({
      resultType: "complete",
      tools: [{ name: "read_notes", inputSchema: { type: "object" } }],
    });
    expect(fake.requests.map((request) => request.method)).toEqual(["server/discover", "tools/list"]);
    expect(fake.seenHeaders[1]?.["mcp-protocol-version"]).toBe(MODERN);
    expect(fake.seenHeaders[1]?.["mcp-method"]).toBe("tools/list");
    expect(fake.seenHeaders[1]?.["mcp-session-id"]).toBeUndefined();
    expect(metaOf(fake.requests[1])).toEqual({
      "io.modelcontextprotocol/protocolVersion": MODERN,
      "io.modelcontextprotocol/clientInfo": { name: "OpenMausBot modern", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    });

    const beforeClose = fake.seenPaths.length;
    await client.close();
    expect(fake.seenPaths).toHaveLength(beforeClose);
  });

  it("carries MCP Apps capabilities in modern per-request metadata", async () => {
    const extensions = { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } };
    fake = await startFakeHttpMcp({ modern: true });
    client = new RemoteMcpClient({ type: "http", url: fake.url, headers: {} });
    await client.initialize("OpenMausBot", AbortSignal.timeout(5_000), { extensions });
    expect(client.extensions).toBe("ok");
    expect(metaOf(fake.requests[0])["io.modelcontextprotocol/clientCapabilities"]).toEqual({ extensions });
    await client.request("tools/list", {}, AbortSignal.timeout(5_000));
    expect(metaOf(fake.requests[1])["io.modelcontextprotocol/clientCapabilities"]).toEqual({ extensions });
  });

  it("falls back to the initialize handshake when discovery is not implemented", async () => {
    fake = await startFakeHttpMcp();
    client = new RemoteMcpClient({ type: "http", url: fake.url, headers: {} });
    await client.initialize("legacy client", AbortSignal.timeout(5_000));
    expect(fake.requests.map((request) => request.method)).toEqual(["server/discover", "initialize", "notifications/initialized"]);
    expect(metaOf(fake.requests[0])).toMatchObject({
      "io.modelcontextprotocol/protocolVersion": MODERN,
      "io.modelcontextprotocol/clientInfo": { name: "legacy client", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    });
    expect(fake.initializes).toEqual([{
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "legacy client", version: "1" },
    }]);
  });

  it("uses the legacy version a modern server advertises after rejecting discovery", async () => {
    const seen: Array<{ method: string; protocolVersion?: unknown; header?: string | null }> = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async (_url, init) => {
        const frame = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: Record<string, unknown> };
        seen.push({ method: frame.method, protocolVersion: frame.params?.protocolVersion, header: new Headers(init?.headers).get("mcp-protocol-version") });
        if (frame.method === "server/discover") {
          return json({ jsonrpc: "2.0", id: frame.id, error: {
            code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-06-18"] },
          } }, 400);
        }
        if (frame.method === "initialize") {
          if (frame.params?.protocolVersion !== "2025-06-18") {
            return json({ jsonrpc: "2.0", id: frame.id, error: {
              code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-06-18"] },
            } }, 400);
          }
          return json({ jsonrpc: "2.0", id: frame.id, result: {
            protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "older", version: "1" },
          } });
        }
        return new Response(null, { status: 202 });
      },
    });
    const result = await client.initialize("OpenMausBot", AbortSignal.timeout(5_000));
    expect(result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "older" } });
    expect(seen).toEqual([
      { method: "server/discover", protocolVersion: undefined, header: MODERN },
      { method: "initialize", protocolVersion: "2025-06-18", header: null },
      { method: "notifications/initialized", protocolVersion: undefined, header: "2025-06-18" },
    ]);
  });

  it("retries a legacy initialize once with the advertised 2025-06-18 revision", async () => {
    const offered: unknown[] = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async (_url, init) => {
        const frame = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: Record<string, unknown> };
        if (frame.method === "server/discover") return new Response("<html>unknown</html>", { status: 404 });
        if (frame.method === "initialize") {
          offered.push(frame.params?.protocolVersion);
          if (frame.params?.protocolVersion === "2025-11-25") {
            return json({ jsonrpc: "2.0", id: frame.id, error: {
              code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-06-18"] },
            } }, 400);
          }
          return json({ jsonrpc: "2.0", id: frame.id, result: {
            protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "older", version: "1" },
          } });
        }
        return new Response(null, { status: 202 });
      },
    });
    await client.initialize("OpenMausBot", AbortSignal.timeout(5_000));
    expect(offered).toEqual(["2025-11-25", "2025-06-18"]);
  });

  it("filters invalid x-mcp-header tools and emits Mcp-Param headers from valid schemas", async () => {
    fake = await startFakeHttpMcp({
      modern: true,
      tools: [
        { name: "execute_sql", inputSchema: { type: "object", properties: {
          region: { type: "string", "x-mcp-header": "Region" },
          tenant: { type: "integer", "x-mcp-header": "Tenant-Id" },
          dry_run: { type: "boolean", "x-mcp-header": "Dry-Run" },
          nested: { type: "object", properties: { env: { type: "string", "x-mcp-header": "Env" } } },
          query: { type: "string" },
        } } },
        { name: "empty_name", inputSchema: { type: "object", properties: { a: { type: "string", "x-mcp-header": "" } } } },
        { name: "bad_token", inputSchema: { type: "object", properties: { a: { type: "string", "x-mcp-header": "bad name" } } } },
        { name: "duplicate", inputSchema: { type: "object", properties: {
          a: { type: "string", "x-mcp-header": "Region" },
          b: { type: "string", "x-mcp-header": "region" },
        } } },
        { name: "number_type", inputSchema: { type: "object", properties: { a: { type: "number", "x-mcp-header": "Number" } } } },
        { name: "under_items", inputSchema: { type: "object", properties: {
          values: { type: "array", items: { type: "string", "x-mcp-header": "Item" } },
        } } },
        { name: "under_anyof", inputSchema: { type: "object", properties: {
          a: { anyOf: [{ type: "string", "x-mcp-header": "Any" }] },
        } } },
        { name: "under_ref", inputSchema: { type: "object", properties: {
          a: { type: "string", $ref: "#/$defs/a", "x-mcp-header": "Ref" },
        } } },
        { name: "plain", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
      ],
    });
    client = new RemoteMcpClient({ type: "http", url: fake.url, headers: {} });
    await client.initialize("OpenMausBot", AbortSignal.timeout(5_000));
    const listed = await client.request("tools/list", {}, AbortSignal.timeout(5_000)) as { tools: Array<{ name: string }> };
    expect(listed.tools.map((tool) => tool.name)).toEqual(["execute_sql", "plain"]);

    const args = { region: "us-west1", tenant: 42, dry_run: true, nested: { env: "prod" }, query: "select 1" };
    await client.request("tools/call", { name: "execute_sql", arguments: args }, AbortSignal.timeout(5_000));
    const headers = fake.seenHeaders.at(-1)!;
    expect(headers["mcp-method"]).toBe("tools/call");
    expect(headers["mcp-name"]).toBe("execute_sql");
    expect(headers["mcp-param-region"]).toBe("us-west1");
    expect(headers["mcp-param-tenant-id"]).toBe("42");
    expect(headers["mcp-param-dry-run"]).toBe("true");
    expect(headers["mcp-param-env"]).toBe("prod");
    expect(fake.calls[0]).toMatchObject({ name: "execute_sql", arguments: args });

    const before = fake.calls.length;
    await expect(client.request("tools/call", { name: "execute_sql", arguments: { tenant: "not-an-integer" } }, AbortSignal.timeout(5_000)))
      .rejects.toThrow("Mcp-Param-Tenant-Id");
    expect(fake.calls).toHaveLength(before);
    await expect(client.request("tools/call", { name: "execute_sql", arguments: { tenant: Number.MAX_SAFE_INTEGER + 1 } }, AbortSignal.timeout(5_000)))
      .rejects.toThrow("Mcp-Param-Tenant-Id");
    expect(fake.calls).toHaveLength(before);
  });

  it("encodes unsafe parameter values and resource names in headers", async () => {
    fake = await startFakeHttpMcp({
      modern: true,
      tools: [{ name: "encode", inputSchema: { type: "object", properties: {
        padded: { type: "string", "x-mcp-header": "Padded" },
        unicode: { type: "string", "x-mcp-header": "Unicode" },
        newline: { type: "string", "x-mcp-header": "Newline" },
        sentinel: { type: "string", "x-mcp-header": "Sentinel" },
        integer: { type: "integer", "x-mcp-header": "Integer" },
        boolean: { type: "boolean", "x-mcp-header": "Boolean" },
      } } }],
      resources: [{ uri: "file:///päth" }],
    });
    client = new RemoteMcpClient({ type: "http", url: fake.url, headers: {} });
    await client.initialize("OpenMausBot", AbortSignal.timeout(5_000));
    await client.request("tools/list", {}, AbortSignal.timeout(5_000));
    const encode = (value: string) => `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
    await client.request("tools/call", { name: "encode", arguments: {
      padded: " padded ", unicode: "Hello, 世界", newline: "line1\nline2", sentinel: "=?base64?literal?=",
      integer: -7, boolean: false,
    } }, AbortSignal.timeout(5_000));
    const headers = fake.seenHeaders.at(-1)!;
    expect(headers["mcp-param-padded"]).toBe(encode(" padded "));
    expect(headers["mcp-param-unicode"]).toBe(encode("Hello, 世界"));
    expect(headers["mcp-param-newline"]).toBe(encode("line1\nline2"));
    expect(headers["mcp-param-sentinel"]).toBe(encode("=?base64?literal?="));
    expect(headers["mcp-param-integer"]).toBe("-7");
    expect(headers["mcp-param-boolean"]).toBe("false");

    await client.request("resources/read", { uri: "file:///päth" }, AbortSignal.timeout(5_000));
    const readHeaders = fake.seenHeaders.at(-1)!;
    expect(readHeaders["mcp-method"]).toBe("resources/read");
    expect(readHeaders["mcp-name"]).toBe(encode("file:///päth"));
  });

  it("rejects input-required and unknown resultType values, and accepts an absent resultType", async () => {
    const results = [
      { resultType: "input_required", inputRequests: {} },
      { resultType: "future", tools: [] },
      { tools: [] },
    ];
    let index = 0;
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async (_url, init) => {
        const frame = JSON.parse(String(init?.body)) as { id?: number; method: string };
        if (frame.method === "server/discover") {
          return json({ jsonrpc: "2.0", id: frame.id, result: {
            resultType: "complete", supportedVersions: [MODERN], capabilities: { tools: {} },
          } });
        }
        return json({ jsonrpc: "2.0", id: frame.id, result: results[index++] });
      },
    });
    await client.initialize("OpenMausBot", AbortSignal.timeout(5_000));
    await expect(client.request("tools/list", {}, AbortSignal.timeout(5_000))).rejects.toThrow("input required");
    await expect(client.request("tools/list", {}, AbortSignal.timeout(5_000))).rejects.toThrow("resultType");
    await expect(client.request("tools/list", {}, AbortSignal.timeout(5_000))).resolves.toEqual({ tools: [] });
  });

  it("aborts a modern request by closing it, without a cancellation notification", async () => {
    const methods: string[] = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async (_url, init) => {
        const frame = JSON.parse(String(init?.body)) as { id?: number; method: string };
        methods.push(frame.method);
        if (frame.method === "server/discover") {
          return json({ jsonrpc: "2.0", id: frame.id, result: {
            resultType: "complete", supportedVersions: [MODERN], capabilities: { tools: {} },
          } });
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("modern request cancelled")), { once: true });
        });
      },
    });
    await client.initialize("OpenMausBot", AbortSignal.timeout(5_000));
    const controller = new AbortController();
    const pending = client.request("tools/list", {}, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow("modern request cancelled");
    expect(methods).toEqual(["server/discover", "tools/list"]);
  });

  it("refreshes tools/list and retries once after HeaderMismatch", async () => {
    const methods: string[] = [];
    const regionHeaders: Array<string | null> = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async (_url, init) => {
        const frame = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { name?: string } };
        methods.push(frame.method);
        if (frame.method === "server/discover") {
          return json({ jsonrpc: "2.0", id: frame.id, result: {
            resultType: "complete", supportedVersions: [MODERN], capabilities: { tools: {} },
          } });
        }
        if (frame.method === "tools/list") {
          return json({ jsonrpc: "2.0", id: frame.id, result: {
            resultType: "complete",
            tools: [{ name: "run", inputSchema: { type: "object", properties: {
              region: { type: "string", "x-mcp-header": "Region" },
            } } }],
          } });
        }
        if (frame.method === "tools/call") {
          const region = new Headers(init?.headers).get("mcp-param-region");
          regionHeaders.push(region);
          if (region !== "us-east-1") {
            return json({ jsonrpc: "2.0", id: frame.id, error: { code: -32020, message: "Header mismatch" } }, 400);
          }
          return json({ jsonrpc: "2.0", id: frame.id, result: { resultType: "complete", content: [] } });
        }
        throw new Error(`unexpected method ${frame.method}`);
      },
    });
    await client.initialize("OpenMausBot", AbortSignal.timeout(5_000));
    await client.request("tools/call", { name: "run", arguments: { region: "us-east-1" } }, AbortSignal.timeout(5_000));
    expect(methods).toEqual(["server/discover", "tools/call", "tools/list", "tools/call"]);
    expect(regionHeaders).toEqual([null, "us-east-1"]);
  });

  it("refreshes every tools/list page before retrying a HeaderMismatch", async () => {
    const methods: string[] = [];
    const listCursors: Array<string | null> = [];
    const regionHeaders: Array<string | null> = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async (_url, init) => {
        const frame = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { cursor?: string; name?: string } };
        methods.push(frame.method);
        if (frame.method === "server/discover") {
          return json({ jsonrpc: "2.0", id: frame.id, result: {
            resultType: "complete", supportedVersions: [MODERN], capabilities: { tools: {} },
          } });
        }
        if (frame.method === "tools/list") {
          listCursors.push(frame.params?.cursor ?? null);
          if (frame.params?.cursor === undefined) {
            return json({ jsonrpc: "2.0", id: frame.id, result: {
              resultType: "complete", tools: [{ name: "other", inputSchema: { type: "object" } }], nextCursor: "page-2",
            } });
          }
          if (frame.params?.cursor === "page-2") {
            return json({ jsonrpc: "2.0", id: frame.id, result: {
              resultType: "complete",
              tools: [{ name: "run", inputSchema: { type: "object", properties: {
                region: { type: "string", "x-mcp-header": "Region" },
              } } }],
            } });
          }
        }
        if (frame.method === "tools/call") {
          const region = new Headers(init?.headers).get("mcp-param-region");
          regionHeaders.push(region);
          if (region !== "eu-west-1") {
            return json({ jsonrpc: "2.0", id: frame.id, error: { code: -32020, message: "Header mismatch" } }, 400);
          }
          return json({ jsonrpc: "2.0", id: frame.id, result: { resultType: "complete", content: [] } });
        }
        throw new Error(`unexpected method ${frame.method}`);
      },
    });
    await client.initialize("OpenMausBot", AbortSignal.timeout(5_000));
    await expect(client.request("tools/call", { name: "run", arguments: { region: "eu-west-1" } }, AbortSignal.timeout(5_000)))
      .resolves.toEqual({ resultType: "complete", content: [] });
    expect(methods).toEqual(["server/discover", "tools/call", "tools/list", "tools/list", "tools/call"]);
    expect(listCursors).toEqual([null, "page-2"]);
    expect(regionHeaders).toEqual([null, "eu-west-1"]);
  });

  it.each([401, 403])("does not treat HTTP %i from discovery as a legacy server", async (status) => {
    const methods: string[] = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async (_url, init) => {
        const frame = JSON.parse(String(init?.body)) as { id?: number; method: string };
        methods.push(frame.method);
        return json({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: "Sign in required" } }, status);
      },
    });
    await expect(client.initialize("OpenMausBot", AbortSignal.timeout(5_000))).rejects.toMatchObject({ kind: "status", status });
    expect(methods).toEqual(["server/discover"]);
  });

  it("uses a legacy version advertised by a successful discovery result", async () => {
    const calls: Array<{ method: string; protocolVersion?: unknown; header?: string | null }> = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async (_url, init) => {
        const frame = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: Record<string, unknown> };
        calls.push({ method: frame.method, protocolVersion: frame.params?.protocolVersion, header: new Headers(init?.headers).get("mcp-protocol-version") });
        if (frame.method === "server/discover") {
          return json({ jsonrpc: "2.0", id: frame.id, result: {
            resultType: "complete", supportedVersions: ["2025-06-18"], capabilities: { tools: {} },
          } });
        }
        if (frame.method === "initialize") {
          return json({ jsonrpc: "2.0", id: frame.id, result: {
            protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" },
          } });
        }
        return new Response(null, { status: 202 });
      },
    });
    await expect(client.initialize("OpenMausBot", AbortSignal.timeout(5_000)))
      .resolves.toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "legacy" } });
    expect(calls).toEqual([
      { method: "server/discover", protocolVersion: undefined, header: MODERN },
      { method: "initialize", protocolVersion: "2025-06-18", header: null },
      { method: "notifications/initialized", protocolVersion: undefined, header: "2025-06-18" },
    ]);
  });

  it("accepts modern results over an event stream response", async () => {
    fake = await startFakeHttpMcp({
      modern: true, answer: "event-stream",
      tools: [{ name: "streamed", inputSchema: { type: "object" } }],
    });
    client = new RemoteMcpClient({ type: "http", url: fake.url, headers: {} });
    await client.initialize("OpenMausBot", AbortSignal.timeout(5_000));
    await expect(client.request("tools/list", {}, AbortSignal.timeout(5_000))).resolves.toMatchObject({
      resultType: "complete", tools: [{ name: "streamed" }],
    });
    await expect(client.request("tools/call", { name: "streamed", arguments: {} }, AbortSignal.timeout(5_000)))
      .resolves.toMatchObject({ resultType: "complete", content: [{ type: "text", text: "remote execution recorded" }] });
  });
});
