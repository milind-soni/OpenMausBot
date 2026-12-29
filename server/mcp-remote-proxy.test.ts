import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { build } from "esbuild";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { CALL_TOOL, DESCRIBE_TOOL, INSTRUCTIONS_CHARS, SEARCH_TOOL, SIGNATURE_CHARS } from "./mcp-directory.ts";
import { mcpFailureKind } from "./mcp-failure.ts";
import { gateServer, mcpStdioServer } from "./mcp-gate-config.ts";
import { SERVER_ROOT } from "./proxy-paths.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { startFakeHttpMcp, type FakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { makeTestTls, TEST_TLS_HOST } from "./testing/test-tls.ts";
import { createPageSchema } from "./testing/oversized-tool-schema.ts";
import { whopLikeCatalog } from "./testing/whop-like-catalog.ts";
import { schemaBytes, TOOL_SCHEMA_PROFILE_ENV } from "./tool-schema-profile.ts";
import { TOOL_LIMIT_ENV } from "./tool-count-limit.ts";
import { TEXT_ONLY_TOOLS_ENV } from "./mcp-text-only.ts";

const TOKEN = "disposable-remote-fixture-token";
type Frame = { id?: string | number; method?: string; params?: Record<string, unknown> };

async function remoteFixture(mode: "http" | "event-stream" | "sse", options: {
  /** serve 2026-07-28 discovery and per-request metadata; otherwise behave as a legacy initialize server */
  modern?: boolean;
  strictMetaVersion?: boolean;
  echoProtocolVersion?: string;
  /** after server/discover, refuse any request that leaves out one of the three io.modelcontextprotocol/* _meta
   * fields Fastmail's remote MCP requires, as HTTP 400 "missing session ID" */
  requireDiscoveryMeta?: boolean;
  /** answer server/discover as a server that only knows the initialize handshake does */
  refuseDiscover?: boolean;
  /** 2026-07-28 Streamable HTTP: a request whose MCP-Protocol-Version header disagrees with its _meta is 400 */
  requireMatchingVersion?: boolean;
  /** answer every initialize after the first with this HTTP status */
  refuseReopening?: number;
} = {}) {
  const calls: string[] = [];
  const frames: Frame[] = [];
  const headers: IncomingMessage["headers"][] = [];
  const events = new EventEmitter();
  const streams = new Set<ServerResponse>();
  let signalClosed!: () => void;
  const closed = new Promise<void>((resolve) => { signalClosed = resolve; });
  const server = createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
      if (req.method === "DELETE") { signalClosed(); return res.writeHead(204).end(); }
      if (mode === "sse" && req.method === "GET") {
        streams.add(res);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: endpoint\ndata: /messages\n\n");
        res.on("close", () => { streams.delete(res); signalClosed(); });
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk.toString();
      const frame = JSON.parse(body) as Frame;
      frames.push(frame);
      headers.push({ ...req.headers });
      const meta: unknown = frame.params?._meta;
      if (options.modern && frame.method !== undefined && frame.id !== undefined && frame.method !== "initialize") {
        const carried = meta && typeof meta === "object" && !Array.isArray(meta) ? meta as Record<string, unknown> : undefined;
        const required = ["io.modelcontextprotocol/protocolVersion", "io.modelcontextprotocol/clientInfo", "io.modelcontextprotocol/clientCapabilities"];
        if (!carried || required.some((key) => !Object.hasOwn(carried, key))) {
          return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0", id: frame.id, error: { code: -32602, message: "Invalid params: missing required request metadata" },
          }));
        }
        if (req.headers["mcp-protocol-version"] !== carried["io.modelcontextprotocol/protocolVersion"] || req.headers["mcp-method"] !== frame.method) {
          return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0", id: frame.id, error: { code: -32020, message: "Header mismatch" },
          }));
        }
      }
      if (options.strictMetaVersion && frame.method !== "server/discover" && !!meta && typeof meta === "object" && Object.hasOwn(meta, "io.modelcontextprotocol/protocolVersion")) {
        return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: frame.id ?? null, error: { code: -32600, message: "Unsupported protocol version" } }));
      }
      // Fastmail's remote MCP: discovery opens a session keyed by the client identity it named, and any
      // later request without all three fields is answered 400 as a session that was never opened.
      if (options.requireDiscoveryMeta && frame.method !== "server/discover" && frame.method !== "initialize"
        && ["notifications/initialized", "notifications/cancelled"].includes(String(frame.method)) === false) {
        const required = ["io.modelcontextprotocol/protocolVersion", "io.modelcontextprotocol/clientInfo", "io.modelcontextprotocol/clientCapabilities"];
        const carried = meta && typeof meta === "object" ? meta as Record<string, unknown> : undefined;
        if (!carried || required.some((key) => !Object.hasOwn(carried, key))) {
          return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0", id: frame.id ?? null, error: { code: -32603, message: "Bad Request: missing session ID" },
          }));
        }
      }
      if (options.requireMatchingVersion && frame.method !== "server/discover" && frame.method !== "initialize" && typeof meta === "object" && meta !== null
        && typeof (meta as Record<string, unknown>)["io.modelcontextprotocol/protocolVersion"] === "string"
        && req.headers["mcp-protocol-version"] !== (meta as Record<string, unknown>)["io.modelcontextprotocol/protocolVersion"]) {
        return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", id: frame.id ?? null, error: { code: -32600, message: "Bad Request: protocol version mismatch" },
        }));
      }
      let result: unknown;
      let error: unknown;
      if ((options.refuseDiscover || !options.modern) && frame.method === "server/discover") {
        return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: frame.id ?? null, error: { code: -32601, message: "Method not found" } }));
      }
      if (options.modern && frame.method === "initialize") {
        return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", id: frame.id ?? null, error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28"] } },
        }));
      }
      if (options.refuseReopening && frame.method === "initialize" && frames.filter((sent) => sent.method === "initialize").length > 1) {
        return res.writeHead(options.refuseReopening).end();
      }
      if (frame.method === "initialize") {
        result = { protocolVersion: options.echoProtocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "disposable", version: "1" } };
      } else if (frame.method === "server/discover") {
        result = {
          resultType: "complete", supportedVersions: ["2026-07-28", "2025-06-18"], capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "disposable", version: "1" } },
          serverInfo: { name: "disposable", version: "1" }, ttlMs: 0, cacheScope: "private",
        };
      } else if (frame.method === "tools/list") {
        result = frame.params?.cursor === "next" ? { tools: [{ name: "write", inputSchema: { type: "object" } }] }
          : { tools: [{ name: "read", inputSchema: { type: "object" } }, { name: "write", inputSchema: { type: "object" } }], nextCursor: "next" };
      } else if (frame.method === "tools/call") {
        const name = frame.params?.name as string;
        calls.push(name);
        events.emit("call", frame);
        if (frame.params?.arguments && (frame.params.arguments as Record<string, unknown>).hold) {
          if (mode === "sse") res.writeHead(202).end();
          return;
        }
        const refusedWith = (frame.params?.arguments as Record<string, unknown>)?.status;
        if (typeof refusedWith === "number") return res.writeHead(refusedWith).end(TOKEN);
        const jsonError = (frame.params?.arguments as Record<string, unknown>)?.jsonError as { status?: number; body?: unknown } | undefined;
        if (jsonError) return res.writeHead(jsonError.status ?? 400, { "content-type": "application/json" }).end(JSON.stringify(jsonError.body));
        if ((frame.params?.arguments as Record<string, unknown>)?.html) return res.writeHead(200, { "content-type": "text/html" }).end("<html><body>Sign in required</body></html>");
        if ((frame.params?.arguments as Record<string, unknown>)?.drop) {
          if (mode === "event-stream") return res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "disposable-session" }).end();
          return res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "disposable-session" }).end(JSON.stringify({ jsonrpc: "2.0", id: "not-the-request", result: {} }));
        }
        if ((frame.params?.arguments as Record<string, unknown>)?.error) error = { code: -32000, message: TOKEN };
        else result = { content: [{ type: "text", text: (frame.params?.arguments as Record<string, unknown>)?.large ? "x".repeat(2_000_000) : "read completed" }] };
      } else {
        if (frame.method === "notifications/cancelled") events.emit("cancelled", frame);
        return res.writeHead(202).end();
      }
      const payload = options.modern && result && typeof result === "object" && !Array.isArray(result)
        ? { resultType: "complete", ...(result as Record<string, unknown>) }
        : result;
      const answer = JSON.stringify({ jsonrpc: "2.0", id: frame.id, ...(error ? { error } : { result: payload }) });
      const session = options.modern ? {} : { "mcp-session-id": "disposable-session" };
      if (mode === "sse") {
        res.writeHead(202).end();
        for (const stream of streams) stream.write(`event: message\ndata: ${answer}\n\n`);
      } else if (mode === "event-stream") {
        res.writeHead(200, { "content-type": "text/event-stream", ...session });
        res.end(`event: message\ndata: ${answer}\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json", ...session }).end(answer);
      }
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    spec: { type: mode === "sse" ? "sse" as const : "http" as const, url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${TOKEN}` } },
    calls, frames, headers, events, closed,
    close: () => new Promise<void>((resolve) => { for (const stream of streams) stream.end(); server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

describe("scoped remote MCP subprocess", () => {
  let child: ChildProcessWithoutNullStreams | undefined;
  let fixture: Awaited<ReturnType<typeof remoteFixture>> | undefined;
  let http: FakeHttpMcp | undefined;
  let scratch: string | undefined;
  let lines: string[];
  let waiter: ((line: string) => void) | undefined;
  let stderr: string;

  function start(descriptor: NonNullable<ReturnType<typeof gateServer>>) {
    lines = [];
    stderr = "";
    child = spawn(descriptor.command, ["--experimental-strip-types", "--no-warnings", ...descriptor.args], {
      stdio: "pipe", env: { ...process.env, ...descriptor.env },
    });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (waiter) { const consume = waiter; waiter = undefined; consume(line); }
      else lines.push(line);
    });
  }

  function send(frame: Frame) { child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`); }
  async function answer() {
    const line = lines.shift() ?? await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No remote reply: ${stderr}`)), 5_000);
      waiter = (value) => { clearTimeout(timer); resolve(value); };
    });
    return JSON.parse(line);
  }
  async function initialize() {
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } });
    expect((await answer()).result.serverInfo.name).toBe("disposable");
    send({ method: "notifications/initialized" });
  }

  afterEach(async () => {
    waiter = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close"); child.kill(); await closed;
    }
    child = undefined;
    await fixture?.close(); fixture = undefined;
    await http?.close(); http = undefined;
    if (scratch) await removeTempDir(scratch);
    scratch = undefined;
  });

  it.each(["http", "event-stream", "sse"] as const)("filters and executes over %s with private headers and orderly shutdown", async (mode) => {
    fixture = await remoteFixture(mode);
    const gated = gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } });
    expect(gated!.args.join(" ")).not.toContain(TOKEN);
    expect(gated!.args.join(" ")).not.toContain(fixture.spec.url);
    start(gated!);
    await initialize();
    send({ id: 2, method: "tools/list" });
    expect((await answer()).result).toEqual({ tools: [{ name: "read", inputSchema: { type: "object" } }], nextCursor: "next" });
    send({ id: 3, method: "tools/list", params: { cursor: "next" } });
    expect((await answer()).result).toEqual({ tools: [] });
    send({ id: 4, method: "tools/call", params: { name: "write", arguments: {} } });
    expect((await answer()).error.code).toBe(-32602);
    expect(fixture.calls).toEqual([]);
    send({ id: 5, method: "tools/call", params: { name: "read", arguments: {} } });
    expect((await answer()).result.content[0].text).toBe("read completed");
    expect(fixture.calls).toEqual(["read"]);
    const stopped = once(child!, "close"); child!.stdin.end();
    expect((await stopped)[0]).toBe(0);
    await fixture.closed;
    expect(fixture.frames.filter((frame) => frame.method === "notifications/initialized")).toHaveLength(1);
  });

  it.each(["http", "sse"] as const)("cancels an in-flight %s call using its remote request ID", async (mode) => {
    fixture = await remoteFixture(mode);
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    const reached = once(fixture.events, "call");
    send({ id: "held-request", method: "tools/call", params: { name: "read", arguments: { hold: true } } });
    const [remote] = await reached;
    const cancelled = once(fixture.events, "cancelled");
    send({ method: "notifications/cancelled", params: { requestId: "held-request" } });
    expect((await cancelled)[0].params.requestId).toBe(remote.id);
    expect(await answer()).toMatchObject({ id: "held-request", error: { code: -32800 } });
  });

  it("does not expose credentials from a remote error", async () => {
    fixture = await remoteFixture("http");
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "tools/call", params: { name: "read", arguments: { error: true } } });
    const reply = await answer();
    expect(reply.error).toBeDefined();
    expect(JSON.stringify(reply)).not.toContain(TOKEN);
    expect(stderr).not.toContain(TOKEN);
  });

  it.each([
    [403, "HTTP 403", "permission (scope)"],
    [404, "HTTP 404", "A new session is open, but this request was not retried"],
    [429, "HTTP 429", "Try again in a moment"],
    [503, "HTTP 503", "Try again later"],
    [418, "Remote MCP request failed (HTTP 418)", "HTTP 418"],
  ])("names HTTP %i from the remote server without its body", async (status, said, hint) => {
    fixture = await remoteFixture("http");
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "tools/call", params: { name: "read", arguments: { status } } });
    const reply = await answer();
    expect(reply.error.code).toBe(-32603);
    expect(reply.error.message).toContain(said);
    expect(reply.error.message).toContain(hint);
    expect(JSON.stringify(reply)).not.toContain(TOKEN);
    expect(JSON.stringify(reply)).not.toContain(fixture.spec.url);
  });

  it.each([
    [401, "then refused the new session's credentials (HTTP 401)", "refused"],
    [503, "a new session could not be opened", "cant-connect"],
  ] as const)("says why when a server ends its session and answers the next handshake with HTTP %i", async (status, said, kind) => {
    fixture = await remoteFixture("http", { refuseReopening: status });
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "tools/call", params: { name: "read", arguments: { status: 404 } } });
    const { message } = (await answer()).error;
    expect(message).toContain(said);
    expect(message).toContain("was not retried");
    expect(mcpFailureKind(message)).toBe(kind);
    expect(fixture.calls).toEqual(["read"]);
  });

  it("names a protocol failure instead of the bare remote error", async () => {
    fixture = await remoteFixture("http");
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "tools/call", params: { name: "read", arguments: { html: true } } });
    const reply = await answer();
    expect(reply.error).toEqual({ code: -32603, message: "unexpected content type" });
    expect(JSON.stringify(reply)).not.toContain("Sign in required");
    expect(JSON.stringify(reply)).not.toContain(fixture.spec.url);
  });

  it("names an event stream that ended without the response", async () => {
    fixture = await remoteFixture("event-stream");
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "tools/call", params: { name: "read", arguments: { drop: true } } });
    const reply = await answer();
    expect(reply.error).toEqual({ code: -32603, message: "event stream ended without the response" });
  });

  it("says when the remote server cannot be reached", async () => {
    fixture = await remoteFixture("http");
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    await fixture.close();
    send({ id: 2, method: "tools/call", params: { name: "read", arguments: {} } });
    const reply = await answer();
    expect(reply.error).toEqual({ code: -32603, message: "Could not reach this MCP server. Check its URL and that it is online." });
    expect(JSON.stringify(reply)).not.toContain(fixture.spec.url);
  });

  it("keeps the engine's protocol revision off the upstream request", async () => {
    fixture = await remoteFixture("http", { strictMetaVersion: true });
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "tools/list", params: { _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": { roots: { listChanged: true } },
      progressToken: "tok-1",
    } } });
    const listed = await answer();
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["read"]);
    const upstreamList = fixture.frames.find((frame) => frame.method === "tools/list")!;
    expect(upstreamList.params?._meta).toEqual({
      "io.modelcontextprotocol/clientCapabilities": { roots: { listChanged: true } },
      progressToken: "tok-1",
    });
  });

  it("still hands server/discover the engine's protocol metadata", async () => {
    fixture = await remoteFixture("http", { modern: true, strictMetaVersion: true });
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "server/discover", params: { _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "codex", version: "0.177.3" },
      "io.modelcontextprotocol/clientCapabilities": { roots: { listChanged: true } },
    } } });
    const discovered = await answer();
    expect(discovered.error).toBeUndefined();
    expect(discovered.result.supportedVersions).toEqual(["2026-07-28", "2025-06-18"]);
    const upstreamDiscover = fixture.frames.filter((frame) => frame.method === "server/discover").at(-1)!;
    expect(upstreamDiscover.params?._meta).toEqual({
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "codex", version: "0.177.3" },
      "io.modelcontextprotocol/clientCapabilities": { roots: { listChanged: true } },
    });
  });

  it("puts the negotiated revision, not a newer echo, on upstream requests", async () => {
    fixture = await remoteFixture("http", { echoProtocolVersion: "2026-07-28" });
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "tools/list" });
    await answer();
    expect(fixture.headers.length).toBeGreaterThan(1);
    const initialized = fixture.frames.findIndex((frame) => frame.method === "notifications/initialized");
    expect(initialized).toBeGreaterThan(0);
    for (const header of fixture.headers.slice(initialized)) expect(header["mcp-protocol-version"]).toBe("2025-11-25");
  });

  it("keeps the discovered client identity on every later request, so a Fastmail-style session is not lost", async () => {
    fixture = await remoteFixture("http", { modern: true, requireDiscoveryMeta: true });
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "server/discover", params: { _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "codex", version: "0.177.3" },
      "io.modelcontextprotocol/clientCapabilities": { roots: { listChanged: true } },
    } } });
    expect((await answer()).result.supportedVersions).toEqual(["2026-07-28", "2025-06-18"]);
    send({ id: 3, method: "tools/list" });
    const listed = await answer();
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["read"]);
    const upstreamList = fixture.frames.find((frame) => frame.method === "tools/list")!;
    expect(upstreamList.params?._meta).toEqual({
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "codex", version: "0.177.3" },
      "io.modelcontextprotocol/clientCapabilities": { roots: { listChanged: true } },
    });
  });

  it("carries those fields on the catalog pages the proxy builds itself", async () => {
    fixture = await remoteFixture("http", { modern: true, requireDiscoveryMeta: true });
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", directory: true, toolScope: { allow: ["mcp:notes:read", "mcp:notes:write"] } })!);
    await initialize();
    send({ id: 2, method: "server/discover", params: { _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "antigravity", version: "1.5.29" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
    } } });
    expect((await answer()).error).toBeUndefined();
    send({ id: 3, method: "tools/list" });
    const reply = await answer();
    expect(reply.error).toBeUndefined();
    const names = reply.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(["read", "write"]);
    const pages = fixture.frames.filter((frame) => frame.method === "tools/list");
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      expect(page.params?._meta).toMatchObject({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "antigravity", version: "1.5.29" },
        "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
      });
    }
    expect(pages[1].params?.cursor).toBe("next");
  });

  it("sends the discovered revision in the header as well as the _meta", async () => {
    fixture = await remoteFixture("http", { modern: true, requireDiscoveryMeta: true, requireMatchingVersion: true });
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "server/discover", params: { _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "codex", version: "0.177.3" },
      "io.modelcontextprotocol/clientCapabilities": { roots: { listChanged: true } },
    } } });
    expect((await answer()).error).toBeUndefined();
    send({ id: 3, method: "tools/list" });
    const listed = await answer();
    expect(listed.error).toBeUndefined();
    const discovered = fixture.frames.findLastIndex((frame) => frame.method === "server/discover");
    const upstreamList = fixture.frames.findIndex((frame) => frame.method === "tools/list");
    expect(fixture.headers[discovered]?.["mcp-protocol-version"]).toBe("2026-07-28");
    expect(fixture.headers[upstreamList]?.["mcp-protocol-version"]).toBe("2026-07-28");
  });

  it("keeps working with a server that refuses discovery and only knows initialize", async () => {
    fixture = await remoteFixture("http", { refuseDiscover: true });
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "server/discover", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } });
    expect((await answer()).error).toBeDefined();
    send({ id: 3, method: "tools/list" });
    const listed = await answer();
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["read"]);
    const upstreamList = fixture.frames.find((frame) => frame.method === "tools/list")!;
    expect(upstreamList.params?._meta).toBeUndefined();
  });

  it("connects a modern-only server through the proxy and emits modern call headers", async () => {
    http = await startFakeHttpMcp({
      modern: true,
      tools: [{ name: "read", inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } } }],
    });
    start(gateServer({
      name: "notes", server: { type: "http", url: http.url, headers: { Authorization: `Bearer ${TOKEN}` } },
      budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] },
    })!);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } });
    const initialized = await answer();
    expect(initialized.result).toEqual({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "fake-http-mcp", version: "1" },
    });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    const listed = await answer();
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["read"]);
    send({ id: 3, method: "tools/call", params: { name: "read", arguments: { region: "us-east-1" } } });
    const called = await answer();
    expect(called.result.content[0].text).toBe("remote execution recorded");
    const headers = http.seenHeaders.at(-1)!;
    expect(headers["mcp-protocol-version"]).toBe("2026-07-28");
    expect(headers["mcp-method"]).toBe("tools/call");
    expect(headers["mcp-name"]).toBe("read");
    expect(headers["mcp-param-region"]).toBe("us-east-1");
    expect(http.initializes).toEqual([]);
    expect(http.requests.map((request) => request.method)).toEqual(["server/discover", "tools/list", "tools/call"]);
    const stopped = once(child!, "close"); child!.stdin.end();
    expect((await stopped)[0]).toBe(0);
  });

  it("opens a modern-only upstream when the engine probes server/discover before initialize", async () => {
    http = await startFakeHttpMcp({
      modern: true,
      tools: [{ name: "read", inputSchema: { type: "object" } }],
    });
    start(gateServer({
      name: "notes", server: { type: "http", url: http.url, headers: { Authorization: `Bearer ${TOKEN}` } },
      budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] },
    })!);
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "codex", version: "0.177.3" },
      "io.modelcontextprotocol/clientCapabilities": { roots: { listChanged: true } },
    };
    send({ id: 1, method: "server/discover", params: { _meta: meta } });
    const discovered = await answer();
    expect(discovered.error).toBeUndefined();
    expect(discovered.result.supportedVersions).toEqual(["2026-07-28"]);
    send({ id: 2, method: "tools/list" });
    const listed = await answer();
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["read"]);
    const discovers = http.requests.filter((request) => request.method === "server/discover");
    expect(discovers).toHaveLength(2);
    expect((discovers.at(-1)?.params as { _meta?: unknown } | undefined)?._meta).toEqual(meta);
    expect(http.requests.map((request) => request.method)).toEqual(["server/discover", "server/discover", "tools/list"]);
  });

  it("writes an upstream failure to stderr as well as the reply", async () => {
    fixture = await remoteFixture("http");
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({ id: 2, method: "tools/call", params: { name: "read", arguments: { status: 400 } } });
    const reply = await answer();
    expect(reply.error.message).toContain("HTTP 400");
    expect(stderr).toContain("mcp-remote-proxy: tools/call failed: Remote MCP request failed (HTTP 400)");
    expect(stderr).not.toContain(TOKEN);
  });

  it("surfaces redacted JSON-RPC error details from HTTP 400 responses", async () => {
    fixture = await remoteFixture("http");
    start(gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
    await initialize();
    send({
      id: 2,
      method: "tools/call",
      params: {
        name: "read",
        arguments: {
          jsonError: {
            status: 400,
            body: {
              jsonrpc: "2.0",
              id: 2,
              error: { code: -32022, message: `Unsupported protocol version for ${TOKEN}`, data: { supported: ["2025-11-25"] } },
            },
          },
        },
      },
    });
    const reply = await answer();
    expect(reply.error.message).toBe("Remote MCP request failed (HTTP 400): Unsupported protocol version for «redacted» (supported: 2025-11-25)");
    expect(stderr).toContain("mcp-remote-proxy: tools/call failed: Remote MCP request failed (HTTP 400): Unsupported protocol version for «redacted» (supported: 2025-11-25)");
    expect(stderr).not.toContain(TOKEN);

    send({
      id: 3,
      method: "tools/call",
      params: {
        name: "read",
        arguments: {
          jsonError: {
            status: 400,
            body: {
              jsonrpc: "2.0",
              id: 3,
              error: { code: -32022, message: `${"p".repeat(280)} ${TOKEN}` },
            },
          },
        },
      },
    });
    const boundary = await answer();
    expect(boundary.error.message).toContain("«redacted»");
    expect(boundary.error.message).not.toContain("disposable-remote");
    expect(stderr).not.toContain(TOKEN);

    const closed = once(child!, "close"); child!.kill(); await closed;
    const shortSecret = "abc123";
    const shortServer = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; }).on("end", () => {
        const frame = JSON.parse(body || "{}") as { id?: unknown; method?: string };
        if (frame.method === "server/discover") {
          res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0", id: frame.id ?? null, error: { code: -32601, message: "Method not found" },
          }));
          return;
        }
        if (frame.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "short", version: "1" } },
          }));
          return;
        }
        if (frame.method === undefined || frame.method.startsWith("notifications/")) {
          res.writeHead(202).end();
          return;
        }
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", id: frame.id ?? null, error: { code: -32022, message: `Rejected credential ${shortSecret}` },
        }));
      });
    });
    await new Promise<void>((resolve) => shortServer.listen(0, "127.0.0.1", resolve));
    try {
      const shortUrl = `http://127.0.0.1:${(shortServer.address() as AddressInfo).port}/mcp`;
      start(gateServer({ name: "notes", server: { type: "http", url: shortUrl, headers: { Authorization: `Bearer ${shortSecret}` } }, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!);
      send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } });
      expect((await answer()).result.serverInfo.name).toBe("short");
      send({ id: 2, method: "tools/list" });
      const shortReply = await answer();
      expect(shortReply.error.message).toBe("Remote MCP request failed (HTTP 400): Rejected credential «redacted»");
      expect(stderr).not.toContain(shortSecret);
    } finally {
      await new Promise((resolve) => shortServer.close(resolve));
    }
  });

  it("runs the shipped helpers without a TypeScript source tree", async () => {
    fixture = await remoteFixture("http");
    scratch = mkdtempSync(join(tmpdir(), "omb-remote-bundle-"));
    await build({ entryPoints: ["mcp-gate.ts", "mcp-remote-proxy.ts"].map((name) => join(SERVER_ROOT, name)), outdir: scratch, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
    const gated = gateServer({ name: "notes", server: fixture.spec, budget: 0, threadId: "fixture", toolScope: { allow: ["mcp:notes:read"] } })!;
    gated.args = [join(scratch, "mcp-gate.js")];
    const upstream = JSON.parse(gated.env.OMB_GATE_UPSTREAM);
    upstream.args = [join(scratch, "mcp-remote-proxy.js")];
    gated.env.OMB_GATE_UPSTREAM = JSON.stringify(upstream);
    start(gated);
    await initialize();
    send({ id: 2, method: "tools/call", params: { name: "read", arguments: { large: true } } });
    expect((await answer()).result.content[0].text).toHaveLength(2_000_000);
    expect(fixture.calls).toEqual(["read"]);
  });
});

describe("remote MCP tool directory", () => {
  type Frame = { id?: number | string; method?: string; result?: any; error?: { code: number; message: string } };
  type Descriptor = { command: string; args?: string[]; env?: Record<string, string> };
  let child: ChildProcessWithoutNullStreams | undefined;
  let fake: FakeHttpMcp | undefined;
  let frames: Frame[];
  let arrived: () => void;
  let nextId: number;
  const catalog = whopLikeCatalog(300);
  const spec = (url: string) => ({ type: "http" as const, url, headers: { Authorization: "Bearer directory-fixture-token" } });

  function start(descriptor: Descriptor, inherited: NodeJS.ProcessEnv = process.env) {
    frames = [];
    nextId = 1;
    arrived = () => {};
    child = spawn(descriptor.command, ["--experimental-strip-types", "--no-warnings", ...(descriptor.args ?? [])], {
      stdio: "pipe", env: { ...inherited, ...descriptor.env },
    });
    createInterface({ input: child.stdout }).on("line", (line) => { frames.push(JSON.parse(line)); arrived(); });
  }
  async function take(match: (frame: Frame) => boolean): Promise<Frame> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const index = frames.findIndex(match);
      if (index !== -1) return frames.splice(index, 1)[0];
      if (Date.now() > deadline) throw new Error(`no matching frame: ${JSON.stringify(frames)}`);
      await new Promise<void>((resolve) => { arrived = resolve; setTimeout(resolve, 100); });
    }
  }
  async function request(method: string, params?: unknown): Promise<Frame> {
    const id = nextId++;
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return take((frame) => frame.id === id);
  }
  async function initialize() {
    expect((await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } })).result.serverInfo.name).toBe("fake-http-mcp");
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }
  const call = async (name: string, args?: unknown) => (await request("tools/call", { name, ...(args === undefined ? {} : { arguments: args }) }));
  const json = (frame: Frame) => JSON.parse(frame.result.content[0].text);

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close"); child.kill(); await closed;
    }
    child = undefined;
    await fake?.close(); fake = undefined;
  });

  it("answers a big catalog with three tools that search, describe and run it", async () => {
    fake = await startFakeHttpMcp({
      tools: catalog, instructions: `Manage a Whop business.\n${"More detail. ".repeat(400)}`,
      callResult: (params) => ({ content: [{ type: "text", text: "paid" }], structuredContent: { echoed: params } }),
    });
    start(mcpStdioServer(spec(fake.url), { directory: { name: "whop" } })!);
    const initialized = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
    expect(initialized.result.instructions.startsWith("Manage a Whop business.\nMore detail.")).toBe(true);
    expect(initialized.result.instructions.length).toBeLessThanOrEqual(INSTRUCTIONS_CHARS);
    const listed = (await request("tools/list")).result.tools;
    expect(listed.map((tool: { name: string }) => tool.name)).toEqual([SEARCH_TOOL, DESCRIBE_TOOL, CALL_TOOL]);
    expect(listed[0].description).toContain('300 tools of the "whop" MCP server (fake-http-mcp)');
    expect(listed[0].description).toContain("About this server: Manage a Whop business. More detail.");

    const found = json(await call(SEARCH_TOOL, { query: "list payments" })).matches;
    expect(found[0].name).toBe("payments_list");
    for (const match of found) expect(match.input.length).toBeLessThanOrEqual(SIGNATURE_CHARS);
    const original = catalog.find((tool) => tool.name === "payments_list")!;
    expect(json(await call(DESCRIBE_TOOL, { name: "payments_list" })).inputSchema).toEqual(original.inputSchema);

    expect((await call(CALL_TOOL, { name: "payments_list", arguments: { company_id: "biz_1" } })).result).toEqual({
      content: [{ type: "text", text: "paid" }], structuredContent: { echoed: { name: "payments_list", arguments: { company_id: "biz_1" } } },
    });
    expect(fake.calls).toEqual([{ name: "payments_list", arguments: { company_id: "biz_1" } }]);
    const unknown = (await call(CALL_TOOL, { name: "payments_teleport", arguments: {} })).result;
    expect(unknown.isError).toBeUndefined();
    expect(unknown.content[0].text).toContain(SEARCH_TOOL);
    expect(fake.calls).toHaveLength(1);
    expect(fake.toolsLists).toBe(1);
  });

  it("checks call_tool's arguments against the tool's own schema before anything runs", async () => {
    fake = await startFakeHttpMcp({ tools: [
      ...catalog,
      { name: "odd_schema", description: "A tool whose schema this validator cannot read.", inputSchema: { type: "object", properties: { id: { $ref: "#/$defs/Missing" } } } },
    ] });
    start(mcpStdioServer(spec(fake.url), { directory: { name: "whop" } })!);
    await initialize();
    const misfit = (await call(CALL_TOOL, { name: "payments_list", arguments: { first: "ten", surprise: true } })).result;
    expect(misfit.isError).toBeUndefined();
    const advice = JSON.parse(misfit.content[0].text);
    expect(advice.problems).toEqual(expect.arrayContaining([
      "must have required property 'company_id'",
      "must NOT have additional properties (surprise)",
      "first: must be integer",
    ]));
    expect(advice.input).toContain("company_id: string");
    expect(fake.calls).toEqual([]);
    expect((await call(CALL_TOOL, { name: "payments_list", arguments: { company_id: "biz_1", first: 10 } })).result.content[0].text).toBe("remote execution recorded");
    expect((await call(CALL_TOOL, { name: "odd_schema", arguments: { id: 7 } })).result.content[0].text).toBe("remote execution recorded");
    expect(fake.calls).toEqual([{ name: "payments_list", arguments: { company_id: "biz_1", first: 10 } }, { name: "odd_schema", arguments: { id: 7 } }]);
  });

  it("fits the tools it lists to the engine's provider profile, and lists them as they came without one", async () => {
    const tools = [{ name: "small", description: "Small.", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
      { name: "create_page", description: "Create a page.", inputSchema: createPageSchema() }];
    fake = await startFakeHttpMcp({ tools });
    start(mcpStdioServer(spec(fake.url))!, { ...process.env, [TOOL_SCHEMA_PROFILE_ENV]: "moonshot" });
    await initialize();
    const [small, page] = (await request("tools/list")).result.tools;
    expect(small).toEqual(tools[0]);
    expect(schemaBytes(page.inputSchema)).toBeLessThanOrEqual(12_000);
    expect(page.description).toContain("OpenMausBot shortened this tool's parameters to fit Kimi's size limit");
    const closed = once(child!, "close"); child!.kill(); await closed;

    start(mcpStdioServer(spec(fake.url))!);
    await initialize();
    expect((await request("tools/list")).result.tools).toEqual(tools);
  });

  it("says to check the address of a server that answers 404 before it opened a session", async () => {
    fake = await startFakeHttpMcp({ exactPath: true });
    start(mcpStdioServer(spec(`${fake.url}/moved`))!);
    expect((await request("initialize", {})).error?.message).toBe("This MCP server's address was not found (HTTP 404). Check its URL in Plugins → MCP servers.");
  });

  it("lists no more of a remote server's tools than its share of the model's tool limit", async () => {
    const tools = ["a", "b", "c"].map((name) => ({ name, inputSchema: { type: "object" } }));
    fake = await startFakeHttpMcp({ tools });
    start(mcpStdioServer(spec(fake.url))!, { ...process.env, [TOOL_LIMIT_ENV]: "1" });
    await initialize();
    expect((await request("tools/list")).result.tools).toEqual(tools.slice(0, 1));
  });

  it("replaces an image in a tool's result with a note a text-only model can read", async () => {
    fake = await startFakeHttpMcp({
      tools: [{ name: "preview", inputSchema: { type: "object" } }],
      callResult: () => ({ content: [{ type: "text", text: "here is the design:" }, { type: "image", data: "QUJD", mimeType: "image/png" }] }),
    });
    start(mcpStdioServer(spec(fake.url))!, { ...process.env, [TEXT_ONLY_TOOLS_ENV]: "1" });
    await initialize();
    expect((await call("preview")).result.content).toEqual([
      { type: "text", text: "here is the design:" },
      { type: "text", text: expect.stringMatching(/^\[Image from this tool's result not shown: this model reads text only \(image\/png, ~1 kB\)\.\]$/) },
    ]);
    start(mcpStdioServer(spec(fake.url))!);
    await initialize();
    expect((await call("preview")).result.content[1]).toEqual({ type: "image", data: "QUJD", mimeType: "image/png" });
  });

  it("reads every page of a paginated catalog, once", async () => {
    fake = await startFakeHttpMcp({ tools: catalog, pageSize: 40 });
    start(mcpStdioServer(spec(fake.url), { directory: { name: "whop" } })!);
    await initialize();
    expect((await request("tools/list")).result.tools[0].description).toContain("300 tools");
    const last = catalog.at(-1)!;
    expect(json(await call(DESCRIBE_TOOL, { name: last.name })).inputSchema).toEqual(last.inputSchema);
    expect(fake.toolsLists).toBe(8);
  });

  it("merges a small paginated catalog into one page", async () => {
    const small = whopLikeCatalog(30);
    fake = await startFakeHttpMcp({ tools: small, pageSize: 7 });
    start(mcpStdioServer(spec(fake.url), { directory: { name: "whop" } })!);
    await initialize();
    expect((await request("tools/list")).result).toEqual({ tools: small });
    expect((await request("tools/list", { cursor: "page-7" })).error?.code).toBe(-32602);
  });

  it.each([
    ["a cursor that repeats", { pageSize: 10, cursorLoop: true }, 2],
    ["more than a hundred pages", { pageSize: 1 }, 100],
  ] as const)("refuses a catalog with %s", async (_case, paging, reads) => {
    fake = await startFakeHttpMcp({ tools: whopLikeCatalog(150), ...paging });
    start(mcpStdioServer(spec(fake.url), { directory: { name: "whop" } })!);
    await initialize();
    expect((await request("tools/list")).error).toEqual({ code: -32603, message: "Remote MCP request failed" });
    expect(fake.toolsLists).toBe(reads);
  });

  it("leaves to the server what a checker in front of it cannot judge fairly", async () => {
    const tool = (name: string, inputSchema: Record<string, unknown>) => ({ name, description: `Checks ${name}.`, inputSchema });
    fake = await startFakeHttpMcp({ tools: [
      ...catalog,
      // a schema that refers to itself forever
      tool("self_ref", { $ref: "#" }),
      // a regular expression that would stall the proxy on the wrong input
      tool("codes_check", { type: "object", properties: { code: { type: "string", pattern: "^(a+)+$" } }, required: ["code"] }),
      // validators disagree on formats: a date for a date-time
      tool("reports_since", { type: "object", properties: { since: { type: "string", format: "date-time" } }, required: ["since"] }),
      // properties a branch declares, refused by a strict reading of the level
      tool("charges_make", { type: "object", additionalProperties: false, properties: { kind: { type: "string" } }, anyOf: [{ properties: { amount: { type: "number" } } }] }),
      tool("headers_send", { type: "object", additionalProperties: false, patternProperties: { "^x-": { type: "string" } } }),
      // too big to be worth compiling
      tool("huge_check", { type: "object", description: "x".repeat(70_000), properties: { id: { type: "string" } }, required: ["id"] }),
      // a keyword no JSON Schema version defines
      tool("notes_tagged", { type: "object", properties: { id: { type: "string", example: "note_1", "x-display": "inline" } }, required: ["id"] }),
    ] });
    start(mcpStdioServer(spec(fake.url), { directory: { name: "whop" } })!);
    await initialize();
    const calls = [
      { name: "self_ref", arguments: { anything: true } },
      { name: "codes_check", arguments: { code: `${"a".repeat(40)}!` } },
      { name: "reports_since", arguments: { since: "2026-10-01" } },
      { name: "charges_make", arguments: { kind: "one-off", amount: 5 } },
      { name: "headers_send", arguments: { "x-trace": "1" } },
      { name: "huge_check", arguments: {} },
    ];
    for (const forwarded of calls) {
      expect((await call(CALL_TOOL, forwarded)).result.content[0].text).toBe("remote execution recorded");
    }
    expect(fake.calls).toEqual(calls);
    expect(JSON.parse((await call(CALL_TOOL, { name: "codes_check", arguments: {} })).result.content[0].text).problems).toContain("must have required property 'code'");
    expect(JSON.parse((await call(CALL_TOOL, { name: "notes_tagged", arguments: {} })).result.content[0].text).problems).toContain("must have required property 'id'");
    expect(fake.calls).toEqual(calls);
  });

  it("passes a small catalog through unchanged", async () => {
    const small = whopLikeCatalog(10);
    fake = await startFakeHttpMcp({ tools: small });
    start(mcpStdioServer(spec(fake.url), { directory: { name: "whop" } })!);
    await initialize();
    expect((await request("tools/list")).result).toEqual({ tools: small });
    expect((await call("payments_list", { company_id: "biz_1" })).result.content[0].text).toBe("remote execution recorded");
  });

  it("lists a big catalog whole when the engine searches tools itself", async () => {
    fake = await startFakeHttpMcp({ tools: catalog });
    start(mcpStdioServer(spec(fake.url))!);
    await initialize();
    expect((await request("tools/list")).result).toEqual({ tools: catalog });
  });

  it("never finds, describes or runs a tool outside the bot's selection", async () => {
    fake = await startFakeHttpMcp({ tools: catalog });
    start(mcpStdioServer(spec(fake.url), { directory: { name: "whop", toolScope: { allow: ["mcp:whop:*"], deny: ["mcp:whop:payments_create"] } } })!);
    await initialize();
    const listed = (await request("tools/list")).result.tools;
    expect(listed[0].description).toContain("299 tools");
    const found = json(await call(SEARCH_TOOL, { query: "create payments", limit: 20 })).matches.map((match: { name: string }) => match.name);
    expect(found).not.toContain("payments_create");
    expect(found).toContain("payments_update");
    expect((await call(DESCRIBE_TOOL, { name: "payments_create" })).result.isError).toBe(true);
    expect((await call(CALL_TOOL, { name: "payments_create", arguments: { company_id: "biz_1" } })).result.isError).toBe(true);
    expect((await call("payments_create", { company_id: "biz_1" })).error?.code).toBe(-32602);
    expect(fake.calls).toEqual([]);
  });

  it("behind the gate, checks and trims call_tool as the tool it runs, and leaves schemas whole", async () => {
    // more than forty selected tools: still a searched catalog, with a narrow selection
    const selected = [...catalog.filter((tool) => tool.name.endsWith("_list")).map((tool) => tool.name), "payments_get", "stats_get"];
    expect(selected.length).toBeGreaterThan(40);
    const padded = whopLikeCatalog(300, 1_000);
    fake = await startFakeHttpMcp({ tools: padded, callResult: () => ({ content: [{ type: "text", text: "r".repeat(5_000) }] }) });
    const gated = gateServer({ name: "whop", server: spec(fake.url), threadId: "directory-fixture", budget: 600,
      toolScope: { allow: selected.map((name) => `mcp:whop:${name}`) }, directory: true });
    expect(gated!.env.OMB_GATE_DIRECTORY).toBe("1");
    start(gated!);
    await initialize();
    const listed = (await request("tools/list")).result.tools;
    expect(listed.map((tool: { name: string }) => tool.name)).toEqual([SEARCH_TOOL, DESCRIBE_TOOL, CALL_TOOL, "query_result"]);
    expect(listed[0].description).toContain(`${selected.length} tools`);
    const found = json(await call(SEARCH_TOOL, { query: "create payments", limit: 20 })).matches.map((match: { name: string }) => match.name);
    expect(found.every((name: string) => selected.includes(name))).toBe(true);
    const refused = await call(CALL_TOOL, { name: "payments_create", arguments: { company_id: "biz_1" } });
    expect(refused.error).toMatchObject({ code: -32602, message: expect.stringContaining("Tool selection excludes") });
    const nameless = (await call(CALL_TOOL, { arguments: {} })).result;
    expect(nameless.isError).toBeUndefined();
    expect(nameless.content[0].text).toContain(SEARCH_TOOL);
    expect(fake.calls).toEqual([]);
    const described = await call(DESCRIBE_TOOL, { name: "payments_list" });
    expect(described.result.content[0].text.length).toBeGreaterThan(600);
    expect(JSON.parse(described.result.content[0].text).inputSchema).toEqual(padded.find((tool) => tool.name === "payments_list")!.inputSchema);
    const ran = (await call(CALL_TOOL, { name: "payments_list", arguments: { company_id: "biz_1" } })).result.content[0].text;
    expect(ran).toContain("⚠️ TRUNCATED by OpenMausBot:");
    expect(fake.calls).toEqual([{ name: "payments_list", arguments: { company_id: "biz_1" } }]);
  });

  it("reads the catalog again after the server says it changed", async () => {
    fake = await startFakeHttpMcp({ tools: catalog, listChangedOnCall: true });
    start(mcpStdioServer(spec(fake.url), { directory: { name: "whop" } })!);
    await initialize();
    expect(json(await call(SEARCH_TOOL, { query: "zebras" })).matches).toEqual([]);
    fake.setTools([...catalog, { name: "zebras_list", description: "List zebras for a company.", inputSchema: { type: "object" } }]);
    await call(CALL_TOOL, { name: "payments_list", arguments: { company_id: "biz_1" } });
    await take((frame) => frame.method === "notifications/tools/list_changed");
    expect(json(await call(SEARCH_TOOL, { query: "zebras" })).matches.map((match: { name: string }) => match.name)).toEqual(["zebras_list"]);
    expect(fake.toolsLists).toBe(2);
  });

  it("reads its settings from a private record when mounts share one environment", async () => {
    fake = await startFakeHttpMcp({ tools: catalog });
    const record = `OMB_REMOTE_MCP_CONFIG_${"a".repeat(64)}`;
    const descriptor = mcpStdioServer(spec(fake.url), { sourceEnv: {}, directory: { name: "whop" }, configEnvName: record })!;
    expect(descriptor.args!.slice(1)).toEqual(["--config-env", record]);
    expect(Object.keys(descriptor.env!)).toEqual([record]);
    expect(descriptor.args!.join(" ")).not.toContain("directory-fixture-token");
    start(descriptor);
    await initialize();
    expect((await request("tools/list")).result.tools).toHaveLength(3);
  });

  const withoutProxies = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?_proxy|no_proxy|node_use_env_proxy)$/i.test(name)));

  // A throwaway certificate for an https:// fake, trusted by the proxy child via NODE_EXTRA_CA_CERTS; undefined without openssl.
  const tlsDir = mkdtempSync(join(tmpdir(), "omb-remote-proxy-tls-"));
  const tls = makeTestTls(tlsDir);
  afterAll(() => removeTempDir(tlsDir));

  // The proxy switch is set for https:// servers only, through CONNECT, which works on Node 24 and 26 alike.
  it.skipIf(!tls)("reaches an internet https server through the person's proxy", async () => {
    fake = await startFakeHttpMcp({ tools: catalog, tls });
    const port = Number(new URL(fake.url).port);
    // a CONNECT proxy that knows where the test's "internet" host lives
    const tunnels: string[] = [];
    const forwarded: string[] = [];
    const sockets = new Set<Socket>();
    const proxy = createServer((req, res) => { forwarded.push(req.url ?? ""); res.writeHead(502).end(); });
    proxy.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
      tunnels.push(req.url ?? "");
      sockets.add(client);
      const upstream = connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(upstream);
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const via = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      const internet = `https://${TEST_TLS_HOST}:${port}/mcp`;
      start(mcpStdioServer(spec(internet), { directory: { name: "whop" }, sourceEnv: { HTTPS_PROXY: via, NODE_EXTRA_CA_CERTS: tls!.certPath } })!, withoutProxies());
      await initialize();
      expect((await request("tools/list")).result.tools).toHaveLength(3);
      expect(tunnels.length).toBeGreaterThan(0);
      expect(tunnels.every((target) => target === `${TEST_TLS_HOST}:${port}`)).toBe(true);
      expect(forwarded).toEqual([]);
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it("reaches a server on this computer directly, past a proxy that could not", async () => {
    fake = await startFakeHttpMcp({ tools: catalog });
    // nothing listens here: a request sent to this "proxy" is refused
    const unreachable = "http://127.0.0.1:9";
    // an http:// server: no proxy switch at all, so a direct connection
    for (const sourceEnv of [{ HTTP_PROXY: unreachable }, { HTTP_PROXY: unreachable, NO_PROXY: "corp.internal" }]) {
      start(mcpStdioServer(spec(fake.url), { directory: { name: "whop" }, sourceEnv })!, withoutProxies());
      await initialize();
      expect((await request("tools/list")).result.tools).toHaveLength(3);
      const stopped = once(child!, "close"); child!.kill(); await stopped;
    }
    const localhost = fake.url.replace("127.0.0.1", "localhost");
    start(mcpStdioServer(spec(localhost), { directory: { name: "whop" }, sourceEnv: { HTTPS_PROXY: unreachable, HTTP_PROXY: unreachable } })!, withoutProxies());
    await initialize();
    expect((await request("tools/list")).result.tools).toHaveLength(3);
  });

  it.skipIf(!tls)("reaches an https server on this computer directly, past a proxy that could not", async () => {
    fake = await startFakeHttpMcp({ tools: catalog, tls });
    const unreachable = "http://127.0.0.1:9";
    const trust = { NODE_EXTRA_CA_CERTS: tls!.certPath };
    for (const [url, sourceEnv] of [
      [fake.url, { HTTPS_PROXY: unreachable }],
      [fake.url, { HTTPS_PROXY: unreachable, NO_PROXY: "corp.internal" }],
      [fake.url.replace("127.0.0.1", "localhost"), { HTTPS_PROXY: unreachable, HTTP_PROXY: unreachable }],
    ] as const) {
      const descriptor = mcpStdioServer(spec(url), { directory: { name: "whop" }, sourceEnv: { ...sourceEnv, ...trust } })!;
      expect(descriptor.env!.NODE_USE_ENV_PROXY).toBe("1");
      start(descriptor, withoutProxies());
      await initialize();
      expect((await request("tools/list")).result.tools).toHaveLength(3);
      const stopped = once(child!, "close"); child!.kill(); await stopped;
    }
  });

  // Node's env-proxy matcher compares an IPv6 host bracketed, so only the "[::1]" NO_PROXY entry keeps https://[::1] direct.
  it.skipIf(!tls)("reaches an https server on IPv6 loopback directly, never through the proxy", async (ctx) => {
    try {
      fake = await startFakeHttpMcp({ tools: catalog, tls, host: "::1" });
    } catch {
      return ctx.skip(); // no IPv6 loopback on this machine
    }
    // a proxy that records what it is asked and answers nothing
    const tunnels: string[] = [];
    const proxy = createServer((req, res) => { tunnels.push(`${req.method} ${req.url}`); res.writeHead(502).end(); });
    proxy.on("connect", (req: IncomingMessage, client: Socket) => { tunnels.push(`CONNECT ${req.url}`); client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const via = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      const descriptor = mcpStdioServer(spec(fake.url), { directory: { name: "whop" }, sourceEnv: { HTTPS_PROXY: via, NODE_EXTRA_CA_CERTS: tls!.certPath } })!;
      expect(descriptor.env!.NODE_USE_ENV_PROXY).toBe("1");
      start(descriptor, withoutProxies());
      const answer = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
      expect(tunnels).toEqual([]);
      // Node 24's fetch checks an https://[::1] certificate against "::1." and refuses it; Node 26 connects.
      if (Number(process.versions.node.split(".")[0]) >= 26) expect(answer.result.serverInfo.name).toBe("fake-http-mcp");
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  // The gate and some engines hand the proxy child this whole environment; Node 24 fails an http:// request through the proxy.
  it("reaches an http server directly when this process turns the proxy switch on", async () => {
    fake = await startFakeHttpMcp({ tools: catalog });
    const unreachable = "http://127.0.0.1:9";
    const inherited = { ...withoutProxies(), NODE_USE_ENV_PROXY: "1", HTTP_PROXY: unreachable, HTTPS_PROXY: unreachable };
    for (const sourceEnv of [inherited, { NODE_USE_ENV_PROXY: "1" }]) {
      const descriptor = mcpStdioServer(spec(fake.url), { directory: { name: "whop" }, sourceEnv })!;
      expect(descriptor.env!.NODE_USE_ENV_PROXY).toBe("0");
      start(descriptor, inherited);
      await initialize();
      expect((await request("tools/list")).result.tools).toHaveLength(3);
      const stopped = once(child!, "close"); child!.kill(); await stopped;
    }
  });

  it("runs from the shipped bundle, schema checks included", async () => {
    fake = await startFakeHttpMcp({ tools: catalog });
    const scratch = mkdtempSync(join(tmpdir(), "omb-directory-bundle-"));
    try {
      await build({ entryPoints: [join(SERVER_ROOT, "mcp-remote-proxy.ts")], outdir: scratch, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
      const descriptor = mcpStdioServer(spec(fake.url), { directory: { name: "whop" } })!;
      start({ ...descriptor, args: [join(scratch, "mcp-remote-proxy.js")] });
      await initialize();
      expect((await request("tools/list")).result.tools).toHaveLength(3);
      const misfit = (await call(CALL_TOOL, { name: "payments_list", arguments: { first: "ten" } })).result;
      expect(JSON.parse(misfit.content[0].text).problems).toContain("first: must be integer");
      expect(fake.calls).toEqual([]);
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("refuses to start on tool directory settings it cannot read", async () => {
    fake = await startFakeHttpMcp({ tools: catalog });
    const descriptor = mcpStdioServer(spec(fake.url))!;
    start({ ...descriptor, env: { ...descriptor.env, OMB_REMOTE_MCP_DIRECTORY: JSON.stringify({ name: "whop", toolScope: { allow: null } }) } });
    const [code] = await once(child!, "close");
    expect(code).toBe(1);
    expect(fake.seenHeaders).toEqual([]);
  });
});
