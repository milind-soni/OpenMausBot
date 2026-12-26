// A phone on the plain listener that asks and then stops reading: its connection stays open, so whatever waits for it
// waits in this process. What waits must stay small, and must not wait for good.
import { createServer, request, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createProxyHandler, type ProxyOptions } from "../src/proxy.ts";
import { waitFor } from "./e2e/wait.ts";

const TOKEN = "omb_test_token";
const MiB = 1024 * 1024;
const STALL_MS = 1_500;

let harness: Server;
const servers: Server[] = [];
let harnessPort = 0;
let respond: (res: ServerResponse) => void = (res) => res.end();
/** The proxy's side of the latest exchange, and the harness's. */
let toPhone: ServerResponse;
let fromHarness: ServerResponse;

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));

async function proxy(extra: Partial<ProxyOptions>): Promise<number> {
  const handle = createProxyHandler({
    harnessPort,
    authenticate: (token) => (token === TOKEN ? { id: "phone-1", cloudDesktopAccess: true, browserControlAccess: true } : null),
    redeem: () => ({ error: "not used here", code: "pairing_code_wrong" }),
    serverName: () => "Test computer",
    ...extra,
  });
  const listener: RequestListener = (req, res) => {
    toPhone = res;
    handle(req, res);
  };
  const server = createServer(listener);
  servers.push(server);
  return listen(server);
}

const ask = (port: number, path: string): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, agent: false, headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
      res.on("error", () => {});
      res.pause();
      resolve(res);
    });
    req.on("error", reject);
    req.end();
  });

/** Several times what the sockets between the two can hold. */
const LIST = Buffer.from(JSON.stringify({ bots: Array.from({ length: 24 * 1024 }, (_, n) => ({ id: `b${n}`, sshAlias: "my-server", text: "word ".repeat(200) })) }));
const sendList = (res: ServerResponse) => res.writeHead(200, { "content-type": "application/json" }).end(LIST);

beforeAll(async () => {
  harness = createServer((_req, res) => {
    fromHarness = res;
    respond(res);
  });
  harnessPort = await listen(harness);
});

afterAll(async () => {
  for (const server of [...servers, harness]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe("a phone that stops reading without closing", () => {
  it("leaves only a small piece of a long list waiting for it", async () => {
    expect(LIST.length).toBeGreaterThan(20 * MiB);
    const port = await proxy({ wholeJsonBodyBytes: 16 * MiB });
    respond = sendList;
    const reply = await ask(port, "/api/bots");
    // Until the sockets are full and nothing moves any more.
    let last = -1;
    await waitFor(async () => {
      const sent = toPhone.socket?.bytesWritten ?? 0;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const still = sent > 0 && sent === last;
      last = sent;
      return still;
    }, 20_000);
    expect(toPhone.writableFinished).toBe(false);
    expect(toPhone.writableLength).toBeLessThan(MiB);
    reply.destroy();
  }, 30_000);

  it.each([["streamed as it is rewritten", 16 * MiB], ["rewritten whole", 64 * MiB]])("loses its connection, and the list %s with it", async (_name, wholeJsonBodyBytes) => {
    const port = await proxy({ wholeJsonBodyBytes, stalledDeviceMs: STALL_MS });
    respond = sendList;
    const reply = await ask(port, "/api/bots");
    await waitFor(() => toPhone.destroyed, 20_000);
    expect(toPhone.writableFinished).toBe(false);
    reply.destroy();
  }, 30_000);

  it("loses an event stream it no longer takes, and the computer's side of it closes", async () => {
    const port = await proxy({ stalledDeviceMs: STALL_MS });
    respond = (res) => void res.writeHead(200, { "content-type": "text/event-stream" }).write(": hello\n\n");
    const reply = await ask(port, "/api/events");
    const event = `data: ${JSON.stringify({ kind: "bot", text: "x".repeat(256 * 1024) })}\n\n`;
    let pushes = 0;
    const push = setInterval(() => (fromHarness.writableLength < MiB && pushes++ < 200 ? fromHarness.write(event) : undefined), 5);
    await waitFor(() => toPhone.destroyed && fromHarness.destroyed, 20_000);
    clearInterval(push);
    reply.destroy();
  }, 30_000);
});

describe("a phone that is only slow or quiet", () => {
  it("gets the whole list however long it takes", async () => {
    const port = await proxy({ wholeJsonBodyBytes: 64 * MiB, stalledDeviceMs: STALL_MS });
    respond = sendList;
    const reply = await ask(port, "/api/bots");
    const started = Date.now();
    let bytes = 0;
    let text = "";
    reply.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      text = chunk.toString("latin1");
      reply.pause();
      setTimeout(() => reply.resume(), 10);
    });
    reply.resume();
    await new Promise((resolve) => reply.on("close", resolve));
    expect(reply.complete).toBe(true);
    expect(bytes).toBe(Number(reply.headers["content-length"]));
    expect(text.endsWith("]}")).toBe(true);
    // Otherwise this proves nothing about the limit.
    expect(Date.now() - started).toBeGreaterThan(STALL_MS);
  }, 60_000);

  it("gets every event of a stream with long texts outside ASCII", async () => {
    const port = await proxy({});
    const count = 150;
    // Long enough in bytes for the response to ask for a wait, too short in characters for its socket to end one.
    respond = async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let id = 0; id < count && !res.destroyed; id++) {
        res.write(`id: ${id}\ndata: ${JSON.stringify({ kind: "bot", text: "é".repeat(35_000 + (id % 4) * 10_000) })}\n\n`);
        if (res.writableLength > 512 * 1024) await new Promise((resolve) => setTimeout(resolve, 3));
      }
      res.end();
    };
    const reply = await ask(port, "/api/events");
    reply.setEncoding("utf8");
    let seen = "";
    reply.on("data", (chunk: string) => {
      seen += chunk;
      reply.pause();
      setTimeout(() => reply.resume(), 2);
    });
    reply.resume();
    await waitFor(() => reply.readableEnded, 30_000);
    expect([...seen.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))).toEqual(Array.from({ length: count }, (_, id) => id));
  }, 40_000);

  it("keeps a recording it paused in the middle of", async () => {
    const port = await proxy({ stalledDeviceMs: 200 });
    const recording = Buffer.alloc(24 * MiB, 7);
    respond = (res) => res.writeHead(200, { "content-type": "audio/mpeg", "content-length": recording.length }).end(recording);
    const reply = await ask(port, "/api/attachments/note.mp3");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(toPhone.destroyed).toBe(false);
    let bytes = 0;
    reply.on("data", (chunk: Buffer) => (bytes += chunk.length));
    reply.resume();
    await waitFor(() => bytes === recording.length, 10_000);
  }, 20_000);

  it("keeps an event stream that has nothing to say", async () => {
    const port = await proxy({ stalledDeviceMs: 200 });
    respond = (res) => void res.writeHead(200, { "content-type": "text/event-stream" }).write(": hello\n\n");
    const reply = await ask(port, "/api/events");
    let seen = "";
    reply.on("data", (chunk: Buffer) => (seen += chunk));
    reply.resume();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(toPhone.destroyed).toBe(false);
    fromHarness.write('data: {"kind":"late"}\n\n');
    await waitFor(() => seen.includes("late"), 5_000);
    reply.destroy();
  }, 15_000);
});
