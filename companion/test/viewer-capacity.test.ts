import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createProxyHandler } from "../src/proxy.ts";

const servers: Server[] = [];
const closers: Array<() => void> = [];
const headers = { authorization: "Bearer fixture-phone" };

async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no fixture port");
  return address.port;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) close();
  for (const server of servers.splice(0).reverse()) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function fixture() {
  const viewer = createServer((_req, res) => res.end("viewer asset"));
  const wss = new WebSocketServer({ server: viewer });
  wss.on("connection", (socket) => socket.on("message", (data) => socket.send(data)));
  const viewerPort = await listen(viewer);
  const harness = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ joinUrl: `http://127.0.0.1:${viewerPort}/vnc.html` }));
  });
  const proxy = createProxyHandler({
    harnessPort: await listen(harness),
    authenticate: (token) => token === "fixture-phone"
      ? { id: "phone", cloudDesktopAccess: true, browserControlAccess: false } : null,
    redeem: () => ({ error: "not pairing", code: "pairing_code_wrong" }),
    serverName: () => "Fixture",
  });
  const sidecar = createServer(proxy);
  sidecar.on("upgrade", proxy.upgrade);
  const port = await listen(sidecar);
  const base = `http://127.0.0.1:${port}`;
  closers.push(() => {
    proxy.closeViewers();
    for (const socket of wss.clients) socket.terminate();
    wss.close();
  });
  const join = async (bot: number) => {
    const response = await fetch(`${base}/api/bots/bot-${bot}/computer/join`, { method: "POST", headers });
    expect(response.status).toBe(200);
    const body = await response.json() as { joinUrl: string };
    return body.joinUrl.split("#")[0];
  };
  const get = async (path: string) => {
    const response = await fetch(`${base}${path}`, { headers });
    const text = await response.text();
    return { status: response.status, text };
  };
  const open = async (path: string) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path.replace(/vnc\.html$/, "websockify")}`, { headers });
    closers.push(() => socket.terminate());
    await once(socket, "open");
    return socket;
  };
  return { join, get, open };
}

it("keeps the oldest viewer and its socket usable when reading at capacity", async () => {
  const f = await fixture();
  const oldest = await f.join(0);
  const socket = await f.open(oldest);
  for (let bot = 1; bot < 64; bot++) await f.join(bot);
  expect(await f.get(oldest)).toEqual({ status: 200, text: "viewer asset" });
  const reply = once(socket, "message", { signal: AbortSignal.timeout(2_000) });
  socket.send("still connected");
  expect(String((await reply)[0])).toBe("still connected");
});

it("replaces an existing viewer at capacity without evicting another bot", async () => {
  const f = await fixture();
  const paths: string[] = [];
  for (let bot = 0; bot < 64; bot++) paths.push(await f.join(bot));
  const replacement = await f.join(63);
  expect((await f.get(paths[0]!)).status).toBe(200);
  expect((await f.get(paths[63]!)).status).toBe(404);
  expect((await f.get(replacement)).status).toBe(200);
});

it("makes room for one new viewer by evicting only the oldest session", async () => {
  const f = await fixture();
  const paths: string[] = [];
  for (let bot = 0; bot < 65; bot++) paths.push(await f.join(bot));
  expect((await f.get(paths[0]!)).status).toBe(404);
  expect((await f.get(paths[1]!)).status).toBe(200);
  expect((await f.get(paths[64]!)).status).toBe(200);
});

it("still removes an expired session on a read", async () => {
  const f = await fixture();
  const path = await f.join(0);
  const expired = Date.now() + 8 * 60 * 60_000 + 1;
  vi.spyOn(Date, "now").mockReturnValue(expired);
  expect((await f.get(path)).status).toBe(404);
});
