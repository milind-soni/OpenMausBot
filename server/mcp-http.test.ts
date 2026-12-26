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
    for (const headers of fake.seenHeaders.slice(1)) expect(headers["mcp-protocol-version"]).toBe(wire);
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

describe("RemoteMcpClient bearer renewal", () => {
  it("renews ahead of expiry and retries once on 401 without looping", async () => {
    const authHeaders: string[] = [];
    const seenTokens: string[] = [];
    const refreshes: boolean[] = [];
    let calls = 0;
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      authHeaders.push(new Headers(init?.headers).get("authorization") ?? "");
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), { headers: { "content-type": "application/json" } });
      if (calls === 2) return new Response("", { status: 401 });
      if (calls === 3) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { ok: true } }), { headers: { "content-type": "application/json" } });
      return new Response("", { status: 401 });
    }) as typeof fetch;

    const client = new RemoteMcpClient(
      { type: "http", url: "https://mcp.example/mcp", headers: { Authorization: "Bearer old" } },
      {
        fetch: mockFetch,
        bearerExpiresAt: Date.now() + 60_000,
        onToken: (token) => seenTokens.push(token),
        refreshBearer: async (refused) => {
          refreshes.push(refused);
          return { token: `tok-${refreshes.length}`, expiresAt: Date.now() + 60 * 60_000 };
        },
      },
    );

    const signal = AbortSignal.timeout(5_000);
    await client.request("ping", undefined, signal);
    expect(refreshes).toEqual([false]);
    expect(authHeaders[0]).toBe("Bearer tok-1");

    await client.request("ping", undefined, signal);
    expect(refreshes).toEqual([false, true]);
    expect(authHeaders.slice(1)).toEqual(["Bearer tok-1", "Bearer tok-2"]);

    await expect(client.request("ping", undefined, signal)).rejects.toMatchObject({ status: 401 });
    expect(refreshes).toEqual([false, true, true]);
    expect(seenTokens).toEqual(["tok-1", "tok-2", "tok-3"]);
  });

  it("aborts a cancelled caller's wait without cancelling the shared renewal", async () => {
    let resolveRefresh!: (value: { token: string; expiresAt: number } | null) => void;
    let refreshCalls = 0;
    const seen: Array<{ method: string; id?: number; auth: string }> = [];
    const client = new RemoteMcpClient(
      { type: "http", url: "https://mcp.example/mcp", headers: { Authorization: "Bearer old" } },
      {
        bearerExpiresAt: Date.now() + 60_000,
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          const payload = JSON.parse(String(init?.body)) as { method: string; id?: number };
          seen.push({ method: payload.method, ...(payload.id !== undefined ? { id: payload.id } : {}), auth: new Headers(init?.headers).get("authorization") ?? "" });
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: payload.id ?? 2, result: { ok: true } }), { headers: { "content-type": "application/json" } });
        }) as typeof fetch,
        refreshBearer: () => {
          refreshCalls += 1;
          return new Promise((resolve) => { resolveRefresh = resolve; });
        },
      },
    );

    const ac = new AbortController();
    const cancelled = client.request("ping", undefined, ac.signal);
    const active = client.request("ping", undefined, AbortSignal.timeout(5_000));
    ac.abort(new Error("caller cancelled"));
    await expect(cancelled).rejects.toThrow("caller cancelled");
    expect(refreshCalls).toBe(1);
    expect(seen).toEqual([]);

    resolveRefresh({ token: "shared-tok", expiresAt: Date.now() + 60 * 60_000 });
    await active;
    expect(refreshCalls).toBe(1);
    expect(seen.filter((entry) => entry.method === "ping")).toEqual([{ method: "ping", id: 2, auth: "Bearer shared-tok" }]);
  });

  it("retries brokered mounts without adding an Authorization header on refreshed: true", async () => {
    const authHeaders: Array<string | null> = [];
    let calls = 0;
    const client = new RemoteMcpClient(
      { type: "http", url: "http://127.0.0.1:9999/b/tok/mcp-srv", headers: {} },
      {
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          authHeaders.push(new Headers(init?.headers).get("authorization"));
          calls += 1;
          if (calls === 1) return new Response("", { status: 401 });
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), { headers: { "content-type": "application/json" } });
        }) as typeof fetch,
        refreshBearer: async (refused, failedToken) => {
          expect({ refused, failedToken }).toEqual({ refused: true, failedToken: undefined });
          return { refreshed: true, expiresAt: Date.now() + 60 * 60_000 };
        },
      },
    );

    await client.request("ping", undefined, AbortSignal.timeout(5_000));
    expect(authHeaders).toEqual([null, null]);
  });
});
