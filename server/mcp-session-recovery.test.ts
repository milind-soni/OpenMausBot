import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { McpHttpError, McpSessionExpiredError, RemoteMcpClient } from "./mcp-http.ts";

type ToolCall = { name: string; session: string | undefined };

/** A streamable HTTP MCP server whose session table and failure modes are under test control. A request
 * carrying an unknown or absent session id gets the plain-text 404 rmcp sends: "Not Found: Session not found". */
class SessionServer {
  private readonly sessions = new Set<string>();
  private nextSession = 1;
  private readonly staleWaiters: Array<() => void> = [];
  readonly initializeHeaders: Array<string | undefined> = [];
  readonly initializedNotifications: Array<string | undefined> = [];
  /** Every tools/call POST that reached the HTTP layer, including those refused for an unknown session. */
  readonly incomingCalls: ToolCall[] = [];
  /** tools/call requests whose handler ran (including one that later fails or returns 404). */
  readonly calls: ToolCall[] = [];
  readonly toolSessions: Array<string | undefined> = [];
  discovers = 0;
  staleHits = 0;
  staleBarrier = 0;
  initializeDelayMs = 0;
  failInitializeStatus: number | undefined;
  strictInitialize: boolean | undefined;
  extensionRefusals = 0;
  rejectListsWith404 = false;
  handler404: "plain" | "gateway" | undefined;
  uncertainWrite: "drop" | "500" | undefined;
  slowCallMs = 0;
  private readonly server: Server;
  url = "";

  constructor() {
    this.server = createServer((request, response) => void this.handle(request, response));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => { this.server.off("error", reject); resolve(); });
    });
    const port = (this.server.address() as AddressInfo).port;
    this.url = `http://127.0.0.1:${port}/mcp`;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.closeAllConnections();
      this.server.close(() => resolve());
    });
  }

  forgetSessions(): void {
    this.sessions.clear();
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST" || request.url !== "/mcp") {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not Found: Page not found");
      return;
    }
    const frame = JSON.parse(await readBody(request)) as {
      id?: unknown;
      method?: unknown;
      params?: { name?: string; capabilities?: { extensions?: unknown } };
    };
    const header = request.headers["mcp-session-id"];
    const session = typeof header === "string" ? header : undefined;
    if (frame.method === "initialize") {
      this.initializeHeaders.push(session);
      if (this.initializeDelayMs) await delay(this.initializeDelayMs);
      if (this.strictInitialize && frame.params?.capabilities?.extensions !== undefined) {
        this.extensionRefusals += 1;
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", id: frame.id ?? null, error: { code: -32602, message: "Invalid message format: Unrecognized field 'extensions'" },
        }));
        return;
      }
      if (this.failInitializeStatus !== undefined) {
        response.writeHead(this.failInitializeStatus, { "content-type": "text/plain" }).end("initialize refused");
        return;
      }
      this.json(response, frame.id, {
        protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "session-fixture", version: "1" },
      }, this.createSession());
      return;
    }
    if (frame.method === "server/discover") {
      this.discovers += 1;
      this.json(response, frame.id, { protocolVersion: "2025-06-18" }, this.createSession());
      return;
    }
    const call = { name: frame.params?.name ?? "", session };
    if (frame.method === "tools/call") this.incomingCalls.push(call);
    if (session === undefined || !this.sessions.has(session)) {
      await this.holdStale();
      response.writeHead(404, { "content-type": "text/plain" }).end("Not Found: Session not found");
      return;
    }
    if (frame.method === "notifications/initialized") {
      this.initializedNotifications.push(session);
      response.writeHead(202).end();
      return;
    }
    if (frame.method === "notifications/cancelled") {
      response.writeHead(202).end();
      return;
    }
    if (frame.method === "tools/list") {
      this.toolSessions.push(session);
      if (this.rejectListsWith404) {
        response.writeHead(404, { "content-type": "text/plain" }).end("Not Found: Session not found");
        return;
      }
      this.json(response, frame.id, { tools: [{ name: "update_task" }, { name: "uncertain_write" }] }, session);
      return;
    }
    if (frame.method === "tools/call") {
      this.calls.push(call);
      if (this.handler404 === "plain") {
        response.writeHead(404, { "content-type": "text/plain" }).end("Not Found: Session not found");
        return;
      }
      if (this.handler404 === "gateway") {
        response.writeHead(404, { "content-type": "text/html" }).end("<h1>Not Found</h1>");
        return;
      }
      if (call.name === "uncertain_write" && this.uncertainWrite === "drop") {
        request.socket.destroy();
        return;
      }
      if (call.name === "uncertain_write" && this.uncertainWrite === "500") {
        response.writeHead(500, { "content-type": "text/plain" }).end("handler failed after writing");
        return;
      }
      if (this.slowCallMs) await delay(this.slowCallMs);
      this.json(response, frame.id, { content: [{ type: "text", text: `ok:${call.name}` }] }, session);
      return;
    }
    response.writeHead(202).end();
  }

  /** Hold every stale-session 404 until the promised number of them are waiting, so they meet the expiry together. */
  private async holdStale(): Promise<void> {
    if (this.staleBarrier <= 0) return;
    this.staleHits += 1;
    if (this.staleHits >= this.staleBarrier) {
      this.staleBarrier = 0;
      for (const release of this.staleWaiters.splice(0)) release();
      return;
    }
    await new Promise<void>((resolve) => { this.staleWaiters.push(resolve); });
  }

  private createSession(): string {
    const session = `s${this.nextSession++}`;
    this.sessions.add(session);
    return session;
  }

  private json(response: ServerResponse, id: unknown, result: unknown, session?: string): void {
    response.writeHead(200, {
      "content-type": "application/json",
      ...(session === undefined ? {} : { "mcp-session-id": session }),
    }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
}

/** A reverse proxy that forwards everything to the MCP server, but replaces the answer to tools/call with 404
 * after the upstream handler already ran. This is the intermediary that no client can tell apart from a lost session. */
async function startMaskingProxy(upstreamUrl: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer);
      const body = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined || name === "host" || name === "content-length" || name === "connection") continue;
        headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const upstream = await fetch(upstreamUrl, {
        method: request.method, headers, ...(body.length ? { body } : {}), signal: AbortSignal.timeout(5_000),
      });
      if (request.method === "POST") {
        let frame: { method?: unknown } = {};
        try { frame = JSON.parse(body.toString("utf8")) as { method?: unknown }; } catch {}
        if (frame.method === "tools/call") {
          await upstream.arrayBuffer();
          response.writeHead(404, { "content-type": "text/html" }).end("<h1>Not Found</h1>");
          return;
        }
      }
      const responseHeaders: Record<string, string> = {};
      upstream.headers.forEach((value, name) => {
        if (name === "content-encoding" || name === "transfer-encoding" || name === "content-length" || name === "connection") return;
        responseHeaders[name] = value;
      });
      response.writeHead(upstream.status, responseHeaders).end(Buffer.from(await upstream.arrayBuffer()));
    })().catch((error) => { response.writeHead(502).end(String(error)); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => resolve(body));
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function signal(): AbortSignal {
  return AbortSignal.timeout(5_000);
}

let server: SessionServer | undefined;
let client: RemoteMcpClient | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
  await server?.close();
  server = undefined;
});

async function connected(options: { extensions?: Record<string, unknown>; strictInitialize?: boolean } = {}): Promise<{ server: SessionServer; client: RemoteMcpClient }> {
  server = new SessionServer();
  server.strictInitialize = options.strictInitialize;
  await server.start();
  client = new RemoteMcpClient({ type: "http", url: server.url, headers: {} });
  await client.initialize("fixture", signal(), options.extensions ? { extensions: options.extensions } : {});
  return { server, client };
}

describe("a remote MCP session the server forgot", () => {
  it("reopens for a protocol read and retries that read on the new session", async () => {
    const pair = await connected();
    pair.server.forgetSessions();

    const listed = await pair.client.request("tools/list", {}, signal());

    expect(listed).toEqual({ tools: [{ name: "update_task" }, { name: "uncertain_write" }] });
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);
    expect(pair.server.initializedNotifications).toEqual(["s1", "s2"]);
    expect(pair.server.toolSessions).toEqual(["s2"]);
  });

  it("does not repeat a tools/call after a 404; it reconnects and reports the expired session", async () => {
    const pair = await connected();
    pair.server.forgetSessions();

    const refused = pair.client.request("tools/call", { name: "add_comment", arguments: { id: "api#1" } }, signal());

    await expect(refused).rejects.toMatchObject({ name: "McpSessionExpiredError", status: 404, reconnected: true });
    await expect(refused).rejects.toBeInstanceOf(McpSessionExpiredError);
    expect(pair.server.incomingCalls.map((call) => [call.name, call.session])).toEqual([["add_comment", "s1"]]);
    expect(pair.server.calls).toHaveLength(0);
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);
    expect(pair.server.initializedNotifications).toEqual(["s1", "s2"]);

    const next = await pair.client.request("tools/call", { name: "add_comment", arguments: { id: "api#1" } }, signal());

    expect(next).toEqual({ content: [{ type: "text", text: "ok:add_comment" }] });
    expect(pair.server.incomingCalls.map((call) => call.session)).toEqual(["s1", "s2"]);
    expect(pair.server.calls.map((call) => [call.name, call.session])).toEqual([["add_comment", "s2"]]);
  });

  it("does not repeat a tool call after a handler writes its effect and then answers 404", async () => {
    const pair = await connected();
    pair.server.handler404 = "plain";

    await expect(pair.client.request("tools/call", { name: "writes_then_404", arguments: {} }, signal()))
      .rejects.toMatchObject({ name: "McpSessionExpiredError", reconnected: true });

    expect(pair.server.calls.map((call) => [call.name, call.session])).toEqual([["writes_then_404", "s1"]]);
    expect(pair.server.incomingCalls).toHaveLength(1);
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);

    pair.server.handler404 = undefined;
    const next = await pair.client.request("tools/call", { name: "update_task", arguments: {} }, signal());
    expect(next).toEqual({ content: [{ type: "text", text: "ok:update_task" }] });
    expect(pair.server.calls.map((call) => [call.name, call.session])).toEqual([["writes_then_404", "s1"], ["update_task", "s2"]]);
  });

  it("does not repeat a tool call when an intermediary masks a completed call with its own 404", async () => {
    server = new SessionServer();
    await server.start();
    const proxy = await startMaskingProxy(server.url);
    try {
      client = new RemoteMcpClient({ type: "http", url: proxy.url, headers: {} });
      await client.initialize("fixture", signal());

      await expect(client.request("tools/call", { name: "masks_after_write", arguments: {} }, signal()))
        .rejects.toMatchObject({ name: "McpSessionExpiredError", reconnected: true });

      expect(server.calls.map((call) => [call.name, call.session])).toEqual([["masks_after_write", "s1"]]);
      expect(server.incomingCalls.map((call) => call.name)).toEqual(["masks_after_write"]);
      expect(server.initializeHeaders).toEqual([undefined, undefined]);
    } finally {
      await client?.close();
      client = undefined;
      await proxy.close();
    }
  });

  it.each(["drop", "500"] as const)("never repeats a write after a failure where its result is uncertain (%s)", async (mode) => {
    const pair = await connected();
    pair.server.uncertainWrite = mode;

    const request = pair.client.request("tools/call", { name: "uncertain_write", arguments: {} }, signal());

    await expect(request).rejects.toMatchObject(mode === "drop" ? { kind: "network" } : { kind: "status", status: 500 });
    expect(pair.server.calls).toHaveLength(1);
    expect(pair.server.incomingCalls).toHaveLength(1);
    expect(pair.server.initializeHeaders).toEqual([undefined]);
  });

  it("reopens only once when four concurrent reads meet the expired session", async () => {
    const pair = await connected();
    pair.server.forgetSessions();
    pair.server.staleBarrier = 4;
    pair.server.initializeDelayMs = 25;

    const results = await Promise.all([0, 1, 2, 3].map(() => pair.client.request("tools/list", {}, signal())));

    expect(results).toHaveLength(4);
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);
    expect(pair.server.initializedNotifications).toEqual(["s1", "s2"]);
    expect(pair.server.toolSessions).toEqual(["s2", "s2", "s2", "s2"]);
    expect(pair.server.staleHits).toBe(4);
  });

  it("does not repeat concurrent tool calls after 404 and reconnects for the following ones", async () => {
    const pair = await connected();
    pair.server.forgetSessions();
    pair.server.staleBarrier = 4;
    pair.server.initializeDelayMs = 25;

    const refused = await Promise.allSettled(["a", "b", "c", "d"].map((name) =>
      pair.client.request("tools/call", { name, arguments: { value: name } }, signal())));

    expect(refused.map((result) => result.status === "rejected" && result.reason instanceof McpSessionExpiredError && result.reason.reconnected))
      .toEqual([true, true, true, true]);
    expect(pair.server.incomingCalls.map((call) => [call.name, call.session]).sort()).toEqual([
      ["a", "s1"], ["b", "s1"], ["c", "s1"], ["d", "s1"],
    ]);
    expect(pair.server.calls).toHaveLength(0);
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);

    const completed = await Promise.all(["a", "b", "c", "d"].map((name) =>
      pair.client.request("tools/call", { name, arguments: { value: name } }, signal())));

    expect(completed).toHaveLength(4);
    expect(pair.server.calls.map((call) => [call.name, call.session]).sort()).toEqual([
      ["a", "s2"], ["b", "s2"], ["c", "s2"], ["d", "s2"],
    ]);
    expect(pair.server.incomingCalls).toHaveLength(8);
  });

  it("holds a read and a new tool call that arrive mid-reopen, then sends them once on the new session", async () => {
    const pair = await connected();
    pair.server.forgetSessions();
    pair.server.initializeDelayMs = 60;

    const first = pair.client.request("tools/call", { name: "first", arguments: {} }, signal());
    while (pair.server.initializeHeaders.length < 2) await delay(2);
    const read = pair.client.request("tools/list", {}, signal());
    const second = pair.client.request("tools/call", { name: "second", arguments: {} }, signal());

    await expect(first).rejects.toMatchObject({ name: "McpSessionExpiredError", reconnected: true });
    await expect(read).resolves.toEqual({ tools: [{ name: "update_task" }, { name: "uncertain_write" }] });
    await expect(second).resolves.toEqual({ content: [{ type: "text", text: "ok:second" }] });
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);
    expect(pair.server.incomingCalls.map((call) => [call.name, call.session])).toEqual([["first", "s1"], ["second", "s2"]]);
    expect(pair.server.calls.map((call) => [call.name, call.session])).toEqual([["second", "s2"]]);
    expect(pair.server.toolSessions).toEqual(["s2"]);
  });

  it("never repeats a slow tool call after the caller's timeout", async () => {
    const pair = await connected();
    pair.server.slowCallMs = 250;

    await expect(pair.client.request("tools/call", { name: "slow_write", arguments: {} }, AbortSignal.timeout(60))).rejects.toBeDefined();
    pair.server.slowCallMs = 0;
    await delay(300);

    expect(pair.server.incomingCalls.map((call) => [call.name, call.session])).toEqual([["slow_write", "s1"]]);
    expect(pair.server.calls.map((call) => [call.name, call.session])).toEqual([["slow_write", "s1"]]);
    expect(pair.server.initializeHeaders).toEqual([undefined]);
    await expect(pair.client.request("tools/call", { name: "after_timeout", arguments: {} }, signal()))
      .resolves.toEqual({ content: [{ type: "text", text: "ok:after_timeout" }] });
  });

  it("recovers a read again after a later expiry but gives up after one retry", async () => {
    const pair = await connected();
    pair.server.forgetSessions();
    await pair.client.request("tools/list", {}, signal());
    expect(pair.server.toolSessions).toEqual(["s2"]);

    pair.server.forgetSessions();
    pair.server.rejectListsWith404 = true;
    await expect(pair.client.request("tools/list", {}, signal())).rejects.toMatchObject({ kind: "status", status: 404 });

    expect(pair.server.initializeHeaders).toEqual([undefined, undefined, undefined]);
    expect(pair.server.initializedNotifications).toEqual(["s1", "s2", "s3"]);
    expect(pair.server.toolSessions).toEqual(["s2", "s3"]);
  });

  it("reports a failed reopen for a read and still recovers on the next read", async () => {
    const pair = await connected();
    pair.server.forgetSessions();
    pair.server.failInitializeStatus = 503;

    await expect(pair.client.request("tools/list", {}, signal())).rejects.toMatchObject({ kind: "status", status: 503 });
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);

    pair.server.failInitializeStatus = undefined;
    await expect(pair.client.request("tools/list", {}, signal())).resolves.toEqual({ tools: [{ name: "update_task" }, { name: "uncertain_write" }] });
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined, undefined]);
    expect(pair.server.toolSessions).toEqual(["s2"]);
  });

  it("reports no reconnect when reopening fails after a tool call, without repeating it", async () => {
    const pair = await connected();
    pair.server.forgetSessions();
    pair.server.failInitializeStatus = 503;

    await expect(pair.client.request("tools/call", { name: "update_task", arguments: {} }, signal()))
      .rejects.toMatchObject({ name: "McpSessionExpiredError", reconnected: false });
    expect(pair.server.incomingCalls).toHaveLength(1);
    expect(pair.server.calls).toHaveLength(0);
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);

    pair.server.failInitializeStatus = undefined;
    await expect(pair.client.request("tools/list", {}, signal())).resolves.toEqual({ tools: [{ name: "update_task" }, { name: "uncertain_write" }] });
    await expect(pair.client.request("tools/call", { name: "update_task", arguments: {} }, signal()))
      .resolves.toEqual({ content: [{ type: "text", text: "ok:update_task" }] });
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined, undefined]);
  });

  it("reopens a session opened by server/discover the same way for reads", async () => {
    server = new SessionServer();
    await server.start();
    client = new RemoteMcpClient({ type: "http", url: server.url, headers: {} });

    await client.request("server/discover", { _meta: { "io.modelcontextprotocol/clientInfo": { name: "fixture" } } }, signal());
    server.forgetSessions();
    const listed = await client.request("tools/list", {}, signal());

    expect(listed).toEqual({ tools: [{ name: "update_task" }, { name: "uncertain_write" }] });
    expect(server.discovers).toBe(2);
    expect(server.initializeHeaders).toEqual([]);
    expect(server.toolSessions).toEqual(["s2"]);
  });

  it("does not treat a 404 for a request sent without a session id as an expired session", async () => {
    server = new SessionServer();
    await server.start();
    client = new RemoteMcpClient({ type: "http", url: server.url, headers: {} });

    await expect(client.request("tools/list", {}, signal())).rejects.toBeInstanceOf(McpHttpError);
    expect(server.initializeHeaders).toEqual([]);
    expect(server.discovers).toBe(0);
    expect(server.toolSessions).toEqual([]);
  });

  it("keeps working with a server that refuses extension fields during the reopened handshake", async () => {
    const pair = await connected({ extensions: { "io.modelcontextprotocol/ui": {} }, strictInitialize: true });
    expect(pair.client.extensions).toBe("refused");
    pair.server.forgetSessions();

    const listed = await pair.client.request("tools/list", {}, signal());

    expect(listed).toEqual({ tools: [{ name: "update_task" }, { name: "uncertain_write" }] });
    expect(pair.server.extensionRefusals).toBe(2);
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined, undefined, undefined]);
    expect(pair.server.initializedNotifications).toEqual(["s1", "s2"]);
    expect(pair.server.toolSessions).toEqual(["s2"]);
  });
});
