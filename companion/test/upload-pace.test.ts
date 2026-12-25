// An upload from somebody signed in may take as long as it needs, but not stop, and not come a byte at a time. One from
// anybody else has to be over in one window, however fast it comes. The same on every way in.
import { createServer, type RequestListener, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { createCompanionOriginEndpoint, createCompanionOriginGateway, cleanupCompanionOriginEndpoint } from "../../electron/companion-origin-gateway.mjs";
import { allowLongUpload, paceUploads as paceTheServer } from "../../server/body-deadline.ts";
import { createE2EOrigin } from "../src/e2e/origin.ts";
import { createProxyHandler, type ProxyListener } from "../src/proxy.ts";
import { paceUploads } from "../src/upload-pace.ts";

const PACE = { windowMs: 1_500, bytes: 10_000 };
const PIECE = 5_000;
const TOKEN = "omb_test_token";
const closing: Array<() => void> = [];
afterEach(() => { for (const close of closing.splice(0).reverse()) close(); });

async function listen(server: Server, path?: string): Promise<number> {
  closing.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => (path ? server.listen(path, resolve) : server.listen(0, "127.0.0.1", resolve)));
  return path ? 0 : (server.address() as AddressInfo).port;
}

const count: RequestListener = (req, res) => {
  let bytes = 0;
  req.on("data", (chunk: Buffer) => (bytes += chunk.length)).on("end", () => res.end(`got ${bytes}`));
};

/** The companion's own handler, before a server that takes everything. */
async function companion(listener: ProxyListener): Promise<RequestListener> {
  const handle = createProxyHandler({
    harnessPort: await listen(createServer(count)),
    authenticate: (token) => (token === TOKEN ? { id: "phone-1", cloudDesktopAccess: false, browserControlAccess: false } : null),
    redeem: () => ({ error: "unused", code: "pairing_code_wrong" }),
    serverName: () => "Test",
  });
  return (req, res) => handle(req, res, listener);
}

const WAYS_IN: Record<string, () => Promise<Duplex>> = {
  "the companion": async () => {
    const server = createServer(await companion("lan"));
    paceUploads(server, PACE);
    return connect(await listen(server), "127.0.0.1");
  },
  "the hosted address": async () => {
    const endpoint = createCompanionOriginEndpoint();
    closing.push(() => cleanupCompanionOriginEndpoint(endpoint));
    const server = createServer(await companion("origin"));
    paceUploads(server, PACE);
    await listen(server, endpoint.socketPath);
    const gateway = createCompanionOriginGateway({ target: endpoint, originPort: 0, uploadPace: PACE });
    closing.push(() => void gateway.close());
    return connect((await gateway.start()).port, "127.0.0.1");
  },
  "an encrypted stream": async () => {
    const origin = createE2EOrigin(await companion("lan"), () => {}, { headersMs: 30_000, requestMs: PACE.windowMs, requestBytes: PACE.bytes });
    closing.push(() => origin.close());
    return origin.connect({ peer: { kind: "device", id: "phone-1" }, route: "relay" });
  },
  "the server": async () => {
    const server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401).end("{}");
      allowLongUpload(req);
      count(req, res);
    });
    paceTheServer(server, PACE);
    return connect(await listen(server), "127.0.0.1");
  },
};

/** Sends `pieces` of `size` bytes, one every 250 ms, until the connection ends or the whole body is counted. */
async function upload(way: string, declared: number, pieces: number, size: number, token = TOKEN) {
  const stream = await WAYS_IN[way]!();
  const started = Date.now();
  let reply = "";
  const over = new Promise<void>((resolve) => {
    stream.on("data", (chunk: Buffer) => { reply += chunk; if (reply.includes("got ")) resolve(); });
    for (const event of ["end", "close", "error"]) stream.on(event, () => resolve());
  });
  stream.write(`POST /api/bots/b1/read HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${declared}\r\n\r\n`);
  let sent = 0;
  const timer = setInterval(() => (sent++ < pieces && stream.writable ? stream.write("x".repeat(size)) : clearInterval(timer)), 250);
  await over;
  clearInterval(timer);
  stream.destroy();
  return { reply, ms: Date.now() - started };
}

describe.each(Object.keys(WAYS_IN))("an upload to %s", (way) => {
  it("may take longer than one window while it keeps coming", async () => {
    const { reply, ms } = await upload(way, 16 * PIECE, 16, PIECE);
    expect(reply).toContain(`got ${16 * PIECE}`);
    expect(ms).toBeGreaterThan(2 * PACE.windowMs);
  }, 20_000);

  it.each([["stops", 2, PIECE], ["comes a byte at a time", 1_000, 1]] as const)("is ended when it %s", async (_how, pieces, size) => {
    const { reply, ms } = await upload(way, 1_000_000, pieces, size);
    expect(reply).not.toContain("got");
    if (way !== "an encrypted stream") expect(reply).toMatch(/^HTTP\/1\.1 408 /);
    expect(ms).toBeLessThan(10_000);
  }, 20_000);

  it("is refused before its body when nobody signed in sent it, and over after one window", async () => {
    const { reply, ms } = await upload(way, 100_000_000, 1_000, PIECE, "wrong");
    expect(reply).toMatch(/^HTTP\/1\.1 401 /);
    expect(ms).toBeGreaterThan(PACE.windowMs - 200);
    expect(ms).toBeLessThan(PACE.windowMs + 5_000);
  }, 20_000);
});

it("a body somebody not signed in may send is over after one window too, however fast it comes", async () => {
  for (const [pace, answer] of [[paceUploads, "HTTP/1.1 408 Request Timeout"], [paceTheServer, "HTTP/1.1 408 Request Timeout"]] as const) {
    const server = createServer(count);
    pace(server, PACE);
    expect([server.requestTimeout, server.headersTimeout]).toEqual([0, 60_000]);
    const socket = connect(await listen(server), "127.0.0.1");
    let reply = "";
    socket.on("data", (chunk) => (reply += chunk)).on("error", () => {});
    socket.write("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100000000\r\n\r\n");
    const timer = setInterval(() => socket.writable && socket.write("x".repeat(PIECE)), 100);
    await new Promise((resolve) => socket.on("close", resolve));
    clearInterval(timer);
    expect(reply).toContain(answer);
  }
}, 20_000);

it("a request with an Expect nobody knows is refused and its connection closed, and 100-continue still works", async () => {
  const server = createServer(count);
  paceUploads(server, PACE);
  const port = await listen(server);
  // After the first answer the body comes a byte at a time. That holds on to a connection the answer didn't close.
  const send = async (headers: string) => {
    const socket = connect(port, "127.0.0.1");
    let reply = "";
    let timer: ReturnType<typeof setInterval> | undefined;
    socket.on("data", (chunk) => (reply += chunk)).on("error", () => {});
    socket.once("data", () => (timer = setInterval(() => socket.write("x"), 100)));
    socket.write(`POST / HTTP/1.1\r\nHost: x\r\n${headers}\r\n\r\n`);
    await new Promise((resolve) => socket.on("close", resolve));
    clearInterval(timer);
    return reply;
  };
  expect(await send("Content-Length: 1000\r\nExpect: something-else")).toMatch(/^HTTP\/1\.1 417 /);
  const upload = await send("Content-Length: 1\r\nExpect: 100-continue\r\nConnection: close");
  expect(upload).toMatch(/^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 /);
  expect(upload).toContain("got 1");
});
