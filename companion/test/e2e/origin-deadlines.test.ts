import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createE2EOrigin, type E2EOrigin } from "../../src/e2e/origin.ts";

const origins: E2EOrigin[] = [];
const streams: Duplex[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  for (const stream of streams.splice(0)) stream.destroy();
  for (const origin of origins.splice(0)) origin.close();
  vi.useRealTimers();
});

async function fixture(count: number) {
  const requests: Array<{ req: IncomingMessage; res: ServerResponse }> = [];
  let resolveArrived!: () => void;
  const arrived = new Promise<void>((resolve) => { resolveArrived = resolve; });
  const origin = createE2EOrigin((req, res) => {
    requests.push({ req, res });
    req.resume();
    if (requests.length === count) resolveArrived();
  }, () => {}, { headersMs: 100, requestMs: 1_000, requestBytes: 1_024 });
  origins.push(origin);
  const stream = await origin.connect({ peer: { kind: "device", id: "fixture" }, route: "relay" });
  stream.on("error", () => {});
  stream.resume();
  streams.push(stream);
  return { requests, arrived, stream };
}

describe("encrypted origin request deadlines", () => {
  it("still closes incomplete initial request headers", async () => {
    const { stream } = await fixture(1);
    const ended = once(stream, "end");
    stream.write("GET /health HTTP/1.1\r\nHost: phone\r\n");
    await vi.advanceTimersByTimeAsync(100);
    await ended;
  });

  it("keeps a pipelined response alive after the preceding response finishes", async () => {
    const { requests, arrived, stream } = await fixture(2);
    stream.write("GET /first HTTP/1.1\r\nHost: phone\r\n\r\nGET /events HTTP/1.1\r\nHost: phone\r\n\r\n");
    await arrived;
    const firstDone = once(requests[0]!.res, "finish");
    requests[0]!.res.end("first");
    await firstDone;
    await vi.advanceTimersByTimeAsync(101);
    expect(requests[1]!.req.socket.destroyed).toBe(false);

    const lastDone = once(requests[1]!.res, "finish");
    requests[1]!.res.end("last");
    await lastDone;
    await vi.advanceTimersByTimeAsync(100);
    expect(requests[1]!.req.socket.destroyed).toBe(true);
  });

  it("uses the body deadline when a response finishes before its request body", async () => {
    const { requests, arrived, stream } = await fixture(1);
    stream.write("POST /upload HTTP/1.1\r\nHost: phone\r\nContent-Length: 5\r\n\r\na");
    await arrived;
    const { req, res } = requests[0]!;
    const responseDone = once(res, "finish");
    res.end("accepted");
    await responseDone;
    await vi.advanceTimersByTimeAsync(101);
    expect(req.socket.destroyed).toBe(false);

    const bodyDone = once(req, "end");
    stream.write("bcde");
    await bodyDone;
    await vi.advanceTimersByTimeAsync(100);
    expect(req.socket.destroyed).toBe(true);
  });

  it("still closes an unfinished request body at its own deadline", async () => {
    const { requests, arrived, stream } = await fixture(1);
    stream.write("POST /upload HTTP/1.1\r\nHost: phone\r\nContent-Length: 5\r\n\r\na");
    await arrived;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests[0]!.req.socket.destroyed).toBe(true);
  });

  it("keeps an upgraded stream alive when an earlier response finishes", async () => {
    let resolveUpgrade!: (socket: Duplex) => void;
    const upgraded = new Promise<Duplex>((resolve) => { resolveUpgrade = resolve; });
    const origin = createE2EOrigin((_req, res) => res.end("first"), (_req, socket) => {
      resolveUpgrade(socket);
    }, { headersMs: 100, requestMs: 1_000, requestBytes: 1_024 });
    origins.push(origin);
    const stream = await origin.connect({ peer: { kind: "device", id: "fixture" }, route: "relay" });
    streams.push(stream);
    stream.resume();
    stream.write("GET /first HTTP/1.1\r\nHost: phone\r\n\r\nGET /socket HTTP/1.1\r\nHost: phone\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    const socket = await upgraded;
    streams.push(socket);
    await vi.advanceTimersByTimeAsync(101);
    expect(socket.destroyed).toBe(false);
  });
});
