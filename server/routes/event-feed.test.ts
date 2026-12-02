import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { openSse } from "../testing/sse.ts";
import { createUpgrades } from "./upgrades.ts";
import { createEventFeed, type EventWriter } from "./event-feed.ts";

it("disconnects a stalled socket without stalling a healthy event stream", async () => {
  const upgrades = createUpgrades();
  const feed = createEventFeed(upgrades, 60_000, () => true);
  const writers = new Set<EventWriter>();
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    let current: EventWriter;
    feed(req, res, { kind: "session", via: "cookie", scopes: ["client"], session: { id: "reader", tokenHash: "0".repeat(64), label: "fixture", scopes: ["client"], createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000 } }, writer => {
      current = writer;
      writers.add(writer);
      writer.send("hello", '{"kind":"hello"}');
    }, () => writers.delete(current));
  };
  const server = createServer(handle);
  upgrades.attach(server, handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const slow = new WebSocket(`${url}/api/events`, { origin: url });
  const stream = await openSse(`${url}/api/events`);
  try {
    await stream.until(f => f.kind === "hello");
    await expect.poll(() => slow.readyState).toBe(WebSocket.OPEN);
    slow.pause();
    const payload = JSON.stringify({ kind: "message", text: "x".repeat(256 * 1024) });
    for (let n = 0; n < 128 && writers.size === 2; n++) {
      for (const writer of writers) writer.send("message", payload);
      await setImmediate();
    }
    expect(writers.size).toBe(1);
    for (const writer of writers) writer.send("message", '{"kind":"message","text":"still here"}');
    await stream.until(f => f.text === "still here");
  } finally {
    slow.terminate();
    stream.close();
    for (const writer of writers) writer.close();
    upgrades.close();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
});

it("keeps pinging sockets and streams on the shared heartbeat, closes them once their session ends, and pings again after all closed", async () => {
  const everyMs = 25;
  const liveSessions = new Set(["a", "b", "late"]);
  const upgrades = createUpgrades();
  const feed = createEventFeed(upgrades, everyMs, id => liveSessions.has(id));
  const closes = new Map<string, number>();
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const query = new URL(req.url ?? "/", "http://x").searchParams;
    const id = query.get("id") ?? "a", tag = query.get("tag") ?? id;
    const expiresAt = Date.now() + Number(query.get("ttl") ?? 60_000);
    feed(req, res, { kind: "session", via: "cookie", scopes: ["client"], session: { id, tokenHash: "0".repeat(64), label: "fixture", scopes: ["client"], createdAt: 0, lastSeenAt: 0, expiresAt } }, () => {},
      () => closes.set(tag, (closes.get(tag) ?? 0) + 1));
  };
  const server = createServer(handle);
  upgrades.attach(server, handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const socket = (query: string) => {
    const ws = new WebSocket(`${url}/api/events?${query}`, { origin: url });
    const pings: unknown[] = [];
    let closed = false;
    ws.on("message", data => { const frame = JSON.parse(String(data)).frame; if (frame?.kind === "ping") pings.push(frame); });
    ws.on("close", () => { closed = true; });
    return { ws, pings, closed: () => closed };
  };
  const opened: WebSocket[] = [];
  const streams: { close(): void }[] = [];
  try {
    // One socket and one stream on the same cadence share a heartbeat, and both are pinged on every beat.
    const a = socket("id=a&tag=ws-a"); opened.push(a.ws);
    const stream = await openSse(`${url}/api/events?id=a&tag=sse-a`); streams.push(stream);
    await expect.poll(() => a.pings.length, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
    await expect.poll(() => stream.frames.filter(f => f.kind === "ping").length, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
    // A socket whose session lapses is closed at its next beat, and the others keep being pinged.
    const expiring = socket("id=b&tag=ws-expiring&ttl=60"); opened.push(expiring.ws);
    await expect.poll(() => expiring.closed(), { timeout: 5_000 }).toBe(true);
    expect(closes.get("ws-expiring")).toBe(1);
    const before = a.pings.length;
    await expect.poll(() => a.pings.length, { timeout: 5_000 }).toBeGreaterThan(before);
    // An idle session that is no longer live closes both its socket and its stream, each exactly once.
    liveSessions.delete("a");
    await expect.poll(() => a.closed(), { timeout: 5_000 }).toBe(true);
    await expect.poll(() => closes.get("sse-a"), { timeout: 5_000 }).toBe(1);
    expect(closes.get("ws-a")).toBe(1);
    // With every subscriber gone the shared timer stopped; a new socket starts it again and is pinged.
    const late = socket("id=late"); opened.push(late.ws);
    await expect.poll(() => late.pings.length, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
    expect(late.closed()).toBe(false);
  } finally {
    for (const ws of opened) ws.terminate();
    for (const stream of streams) stream.close();
    upgrades.close();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
});
