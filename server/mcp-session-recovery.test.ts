import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { McpHttpError, RemoteMcpClient } from "./mcp-http.ts";

type ToolCall = { name: string; session: string | undefined };

/** A streamable HTTP MCP server whose session table is under test control. Any request carrying an unknown
 * or absent session id gets the same plain-text 404 rmcp sends: "Not Found: Session not found". */
class SessionServer {
  private readonly sessions = new Set<string>();
  private nextSession = 1;
  private readonly staleWaiters: Array<() => void> = [];
  readonly initializeHeaders: Array<string | undefined> = [];
  readonly initializedNotifications: Array<string | undefined> = [];
  readonly callAttempts: ToolCall[] = [];
  readonly calls: ToolCall[] = [];
  readonly toolSessions: Array<string | undefined> = [];
  discovers = 0;
  staleHits = 0;
  staleBarrier = 0;
  initializeDelayMs = 0;
  failInitializeStatus: number | undefined;
  rejectCallsWith404 = false;
  uncertainWrite: "drop" | "500" | undefined;
  private readonly server: Server;
  url = "";

  constructor() {
    this.server = createServer((request, response) => void this.handle(request, response));
  }

  async start(listenPort = 0): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(listenPort, "127.0.0.1", () => { this.server.off("error", reject); resolve(); });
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
    const frame = JSON.parse(await readBody(request)) as { id?: unknown; method?: unknown; params?: { name?: string } };
    const header = request.headers["mcp-session-id"];
    const session = typeof header === "string" ? header : undefined;
    if (frame.method === "initialize") {
      this.initializeHeaders.push(session);
      if (this.initializeDelayMs) await delay(this.initializeDelayMs);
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
      this.json(response, frame.id, { tools: [{ name: "update_task" }, { name: "uncertain_write" }] }, session);
      return;
    }
    if (frame.method === "tools/call") {
      const call = { name: frame.params?.name ?? "", session };
      this.callAttempts.push(call);
      if (this.rejectCallsWith404) {
        response.writeHead(404, { "content-type": "text/plain" }).end("Not Found: Session not found");
        return;
      }
      this.calls.push(call);
      if (frame.params?.name === "uncertain_write" && this.uncertainWrite === "drop") {
        request.socket.destroy();
        return;
      }
      if (frame.params?.name === "uncertain_write" && this.uncertainWrite === "500") {
        response.writeHead(500, { "content-type": "text/plain" }).end("handler failed after writing");
        return;
      }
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

async function connected(): Promise<{ server: SessionServer; client: RemoteMcpClient }> {
  server = new SessionServer();
  await server.start();
  client = new RemoteMcpClient({ type: "http", url: server.url, headers: {} });
  await client.initialize("fixture", signal());
  return { server, client };
}

describe("a remote MCP session the server forgot", () => {
  it("reopens once and sends the refused write on the new session", async () => {
    const pair = await connected();
    await pair.client.request("tools/call", { name: "add_comment", arguments: { id: "api#1", body: "first" } }, signal());
    pair.server.forgetSessions();

    const result = await pair.client.request("tools/call", { name: "add_comment", arguments: { id: "api#1", body: "second" } }, signal());

    expect(result).toEqual({ content: [{ type: "text", text: "ok:add_comment" }] });
    expect(pair.server.calls.map((call) => call.session)).toEqual(["s1", "s2"]);
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);
    expect(pair.server.initializedNotifications).toEqual(["s1", "s2"]);
  });

  it.each(["drop", "500"] as const)("never repeats a write that may already have run (%s)", async (mode) => {
    const pair = await connected();
    pair.server.uncertainWrite = mode;

    const request = pair.client.request("tools/call", { name: "uncertain_write", arguments: {} }, signal());

    await expect(request).rejects.toMatchObject(mode === "drop" ? { kind: "network" } : { kind: "status", status: 500 });
    expect(pair.server.calls).toHaveLength(1);
    expect(pair.server.initializeHeaders).toEqual([undefined]);
  });

  it("reopens only once when four concurrent writes meet the expired session", async () => {
    const pair = await connected();
    pair.server.forgetSessions();
    pair.server.staleBarrier = 4;
    pair.server.initializeDelayMs = 25;

    const results = await Promise.all(["a", "b", "c", "d"].map((name) =>
      pair.client.request("tools/call", { name, arguments: { value: name } }, signal())));

    expect(results).toHaveLength(4);
    expect(pair.server.calls.map((call) => call.name).sort()).toEqual(["a", "b", "c", "d"]);
    expect(pair.server.calls.every((call) => call.session === "s2")).toBe(true);
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);
    expect(pair.server.initializedNotifications).toEqual(["s1", "s2"]);
    expect(pair.server.staleHits).toBe(4);
  });

  it("holds a new request that arrives mid-reopen, then sends it on the new session", async () => {
    const pair = await connected();
    pair.server.forgetSessions();
    pair.server.initializeDelayMs = 60;

    const first = pair.client.request("tools/call", { name: "first", arguments: {} }, signal());
    while (pair.server.initializeHeaders.length < 2) await delay(2);
    const second = pair.client.request("tools/list", {}, signal());

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toEqual({ content: [{ type: "text", text: "ok:first" }] });
    expect(secondResult).toEqual({ tools: [{ name: "update_task" }, { name: "uncertain_write" }] });
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);
    expect(pair.server.calls.map((call) => [call.name, call.session])).toEqual([["first", "s2"]]);
    expect(pair.server.toolSessions).toEqual(["s2"]);
  });

  it("recovers again after a later expiry but retries a request at most once", async () => {
    const pair = await connected();
    pair.server.forgetSessions();
    await pair.client.request("tools/list", {}, signal());
    expect(pair.server.toolSessions).toEqual(["s2"]);

    pair.server.forgetSessions();
    pair.server.rejectCallsWith404 = true;
    await expect(pair.client.request("tools/call", { name: "update_task", arguments: {} }, signal()))
      .rejects.toMatchObject({ kind: "status", status: 404 });

    expect(pair.server.initializeHeaders).toEqual([undefined, undefined, undefined]);
    expect(pair.server.initializedNotifications).toEqual(["s1", "s2", "s3"]);
    expect(pair.server.callAttempts.map((call) => call.session)).toEqual(["s3"]);
  });

  it("does not send the refused request again when reopening fails", async () => {
    const pair = await connected();
    pair.server.forgetSessions();
    pair.server.failInitializeStatus = 503;

    const request = pair.client.request("tools/call", { name: "update_task", arguments: {} }, signal());

    await expect(request).rejects.toMatchObject({ kind: "status", status: 503 });
    expect(pair.server.callAttempts).toHaveLength(0);
    expect(pair.server.initializeHeaders).toEqual([undefined, undefined]);
  });

  it("reopens a session opened by server/discover the same way", async () => {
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

    const request = client.request("tools/list", {}, signal());

    await expect(request).rejects.toBeInstanceOf(McpHttpError);
    expect(server.initializeHeaders).toEqual([]);
    expect(server.discovers).toBe(0);
    expect(server.toolSessions).toEqual([]);
  });
});
