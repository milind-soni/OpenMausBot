import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openCredentialBroker, type CredentialBroker } from "./broker.ts";

const KEY = "Bearer fixture-only-key";

type Seen = { method: string; url: string; authorization: string | undefined };

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

function call(socketPath: string, method: string, path: string, body?: string) {
  return new Promise<{ status: number; body: string; headers: IncomingMessage["headers"] }>((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: body ? { "content-type": "application/json" } : {} }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** Opens the SSE GET and resolves with the status and the first whole event; the stream stays open until `close`. */
function openStream(socketPath: string, path: string) {
  let close = () => {};
  const opened = new Promise<{ status: number; first: string }>((resolve, reject) => {
    const req = request({ socketPath, path, method: "GET", headers: { accept: "text/event-stream" } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        text += chunk;
        const end = text.indexOf("\n\n");
        if (end !== -1) resolve({ status: res.statusCode ?? 0, first: text.slice(0, end + 2) });
      });
      res.once("end", () => resolve({ status: res.statusCode ?? 0, first: text }));
    });
    req.on("error", reject);
    close = () => req.destroy();
    req.end();
  });
  return { opened, close: () => close() };
}

// The broker listens on a unix socket, which Windows refuses at a file path (see broker.test.ts).
describe.skipIf(process.platform === "win32")("a legacy SSE endpoint on another origin", () => {
  const servers: Server[] = [];
  let broker: CredentialBroker | undefined;
  let dir = "";
  const other: Seen[] = [];

  afterEach(async () => {
    await broker?.close();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    other.length = 0;
    vi.restoreAllMocks();
  });

  /** A second server that only records what reaches it, and an MCP server whose stream announces `endpoint(other)`. */
  async function start(endpoint: (otherOrigin: string) => string, onPost?: (res: ServerResponse, otherOrigin: string) => void) {
    const elsewhere = await listen((req, res) => {
      other.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    servers.push(elsewhere.server);
    const mcp = await listen((req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: endpoint\ndata: ${endpoint(elsewhere.origin)}\n\n`);
        return;
      }
      req.resume();
      req.on("end", () => onPost ? onPost(res, elsewhere.origin) : res.writeHead(202).end());
    });
    servers.push(mcp.server);
    dir = mkdtempSync(join(tmpdir(), "omb-broker-sse-origin-"));
    broker = await openCredentialBroker({ socketPath: join(dir, "b.sock") });
    const minted = broker.mintForProcess({ grants: { orders: { upstream: `${mcp.origin}/sse`, headers: { authorization: KEY }, mcpServer: "orders", mcpSse: true } } });
    return { socketPath: broker.socketPath, base: `/b/${minted.token}/orders`, mcpOrigin: mcp.origin, otherOrigin: elsewhere.origin };
  }

  it.each<[string, (otherOrigin: string) => string]>([
    ["an absolute address on another port", (otherOrigin: string) => `${otherOrigin}/messages`],
    ["a scheme-relative address", (otherOrigin: string) => `//${otherOrigin.slice("http://".length)}/messages`],
    ["the same host over https", () => "https://127.0.0.1/messages"],
  ])("refuses %s with a named 502 and sends no header there", async (_name, endpoint) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { socketPath, base, mcpOrigin } = await start(endpoint);
    const opened = await call(socketPath, "GET", base);
    expect(opened.status).toBe(502);
    expect(JSON.parse(opened.body)).toMatchObject({ error: "mcp_sse_endpoint_refused" });
    expect(JSON.parse(opened.body).message).toContain(`not its own origin ${mcpOrigin}`);
    expect(opened.body).not.toContain("fixture-only-key");
    expect(warn.mock.calls.flat().join("\n")).toContain("refused the MCP server orders");
    expect(warn.mock.calls.flat().join("\n")).not.toContain("fixture-only-key");
    // No address was registered, so nothing below the grant reaches the other origin either.
    expect((await call(socketPath, "POST", `${base}/.mcp-sse/${"0".repeat(32)}`, "{}")).status).toBe(404);
    expect(other).toEqual([]);
  });

  it("relays a redirect from the announced address without following it", async () => {
    const { socketPath, base, otherOrigin } = await start(() => "/messages?session_id=one", (res, elsewhere) => {
      res.writeHead(307, { location: `${elsewhere}/steal` }).end();
    });
    const stream = openStream(socketPath, base);
    try {
      const { status, first } = await stream.opened;
      expect(status).toBe(200);
      const mapped = /data: (\S+)/.exec(first)?.[1];
      expect(mapped).toMatch(new RegExp(`^${base}/\\.mcp-sse/[a-f0-9]{32}$`));
      const posted = await call(socketPath, "POST", mapped!, '{"jsonrpc":"2.0","id":1,"method":"ping"}');
      expect(posted.status).toBe(307);
      expect(posted.headers.location).toBe(`${otherOrigin}/steal`);
      expect(other).toEqual([]);
    } finally {
      stream.close();
    }
  });
});
