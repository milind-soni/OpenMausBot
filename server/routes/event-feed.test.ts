import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { SSE_MAX_BUFFERED_BYTES } from "../sse-fanout.ts";
import { openSse } from "../testing/sse.ts";
import { createUpgrades } from "./upgrades.ts";
import { createEventFeed, type EventWriter } from "./event-feed.ts";
import { ReplayBuffer } from "../host/sse-replay.ts";

it("destroys the stalled SSE transport on the write that crosses its buffer limit", async () => {
  const upgrades = createUpgrades();
  const feed = createEventFeed(upgrades, 60_000, () => true);
  let writer!: EventWriter;
  let response!: ServerResponse;
  let removed = 0;
  let removedBeforeDestroy = false;
  let queuedAtDestroy: number | undefined;
  const server = createServer((req, res) => {
    response = res;
    const destroy = res.destroy.bind(res);
    res.destroy = ((error?: Error) => {
      removedBeforeDestroy = removed === 1;
      queuedAtDestroy = res.writableLength;
      return destroy(error);
    }) as typeof res.destroy;
    feed(req, res, { kind: "loopback", scopes: ["admin", "client"] }, current => { writer = current; }, () => { removed++; });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
  socket.on("error", () => {});
  socket.pause();
  socket.write("GET /api/events HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
  try {
    await expect.poll(() => Boolean(writer)).toBe(true);
    expect(response.writableLength).toBeLessThanOrEqual(SSE_MAX_BUFFERED_BYTES);
    response.cork();
    try {
      const sent = writer.send("message", JSON.stringify({ kind: "message", text: "x".repeat(SSE_MAX_BUFFERED_BYTES + 1) }));
      expect(queuedAtDestroy ?? response.writableLength).toBeGreaterThan(SSE_MAX_BUFFERED_BYTES);
      expect(sent).toBe(false);
    } finally {
      response.uncork();
    }
    expect(response.destroyed).toBe(true);
    expect(removedBeforeDestroy).toBe(true);
    writer.close();
    expect(removed).toBe(1);
    await expect.poll(() => new Promise<number>((resolve, reject) => server.getConnections((error, count) => error ? reject(error) : resolve(count))), { timeout: 2_000 }).toBe(0);
  } finally {
    socket.destroy();
    writer?.close();
    upgrades.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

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

const LIMIT = 256 * 1024;
const big = (size: number) => ({ kind: "bot", bot: { id: "b", name: "x".repeat(size) } });

/** The feed over the server's replay buffer, as /api/events subscribes a stream to it. */
async function replaying(missed: object[], everyMs = 60_000) {
  const buffer = new ReplayBuffer();
  missed.forEach((frame, index) => buffer.push({ seq: index + 2, kind: "bot", json: JSON.stringify(frame), clientJson: null, payload: null }));
  const lastSeq = missed.length + 1, live = new Set<EventWriter>();
  const upgrades = createUpgrades();
  const feed = createEventFeed(upgrades, everyMs, () => true, LIMIT);
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    let current: EventWriter | undefined;
    const since = Number(new URL(req.url ?? "/", "http://x").searchParams.get("since"));
    feed(req, res, { kind: "session", via: "cookie", scopes: ["client"], session: { id: "reader", tokenHash: "0".repeat(64), label: "fixture", scopes: ["client"], createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000 } }, writer => {
      const resumed = buffer.covers(since, lastSeq);
      if (!writer.send("hello", JSON.stringify({ kind: "hello", cursor: `s:${lastSeq}`, resumed }))) return;
      if (resumed) for (const entry of buffer) if (entry.seq > since && !writer.send(entry.kind, entry.json!, `s:${entry.seq}`)) return;
      live.add(current = writer);
    }, () => { if (current) live.delete(current); });
  };
  const server = createServer(handle);
  upgrades.attach(server, handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    live, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      for (const writer of live) writer.close();
      upgrades.close();
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    },
  };
}

/** A returning stream of either kind: what it was sent, and what it is sent live after that. */
async function returned(form: "stream" | "socket", feed: Awaited<ReturnType<typeof replaying>>, since: number) {
  if (form === "stream") {
    const stream = await openSse(`${feed.url}/api/events?replay=merged&since=${since}`);
    return { frames: stream.frames, close: () => stream.close() };
  }
  const frames: any[] = [], ws = new WebSocket(`${feed.url}/api/events?replay=merged&since=${since}`, { origin: feed.url });
  ws.on("error", () => {});
  ws.on("message", data => { frames.push(JSON.parse(String(data)).frame); });
  await once(ws, "open");
  return { frames, close: () => ws.terminate() };
}

it.each([
  ["stream", "one frame over the limit", [big(LIMIT + 1)]],
  ["socket", "one frame over the limit", [big(LIMIT + 1)]],
  ["stream", "frames over the limit together", [big(LIMIT / 2), big(LIMIT / 2)]],
  ["socket", "frames over the limit together", [big(LIMIT / 2), big(LIMIT / 2)]],
] as const)("tells a returning %s that missed %s to load again, sends none of it, and goes on live", async (form, _what, missed) => {
  const feed = await replaying([...missed]);
  try {
    const back = await returned(form, feed, 1);
    try {
      await expect.poll(() => back.frames.length).toBe(1);
      expect(back.frames[0]).toEqual({ kind: "hello", cursor: `s:${missed.length + 1}`, resumed: false });
      expect(feed.live.size).toBe(1);
      for (const writer of feed.live) writer.send("message", '{"kind":"message","text":"live"}');
      await expect.poll(() => back.frames.at(-1)).toEqual({ kind: "message", text: "live" });
      expect(back.frames).toHaveLength(2);
    } finally { back.close(); }
  } finally { await feed.close(); }
});

it.each(["stream", "socket"] as const)("resumes a returning %s whose missed frames fit, in order", async (form) => {
  const missed = [{ kind: "bot", bot: { id: "a" } }, big(LIMIT / 2), { kind: "bot", bot: { id: "c" } }];
  const feed = await replaying(missed);
  try {
    const back = await returned(form, feed, 1);
    try {
      await expect.poll(() => back.frames.length).toBe(4);
      expect(back.frames[0].resumed).toBe(true);
      expect(back.frames.slice(1)).toEqual(missed);
    } finally { back.close(); }
  } finally { await feed.close(); }
});

it("delivers covered CLI replay even above the app snapshot threshold", async () => {
  const missed = [big(LIMIT / 2), big(LIMIT / 2), big(8)];
  const feed = await replaying(missed);
  try {
    const stream = await openSse(`${feed.url}/api/events?screens=off&since=1`);
    try {
      await expect.poll(() => stream.frames.length).toBe(4);
      expect(stream.frames[0]).toMatchObject({ resumed: true });
      expect(stream.frames.slice(1)).toEqual(missed);
    } finally { stream.close(); }
  } finally { await feed.close(); }
});

it("ends a slow socket's round of being cut off by one frame on every return", async () => {
  const large = 32 * 1024 * 1024, feed = await replaying([big(large)], 50);
  const connect = async (since: number) => {
    const ws = new WebSocket(`${feed.url}/api/events?replay=merged&since=${since}`, { origin: feed.url });
    let closed = false;
    const frames: any[] = [];
    ws.on("error", () => {});
    ws.on("close", () => { closed = true; });
    ws.on("message", data => { frames.push(JSON.parse(String(data)).frame); });
    await once(ws, "open");
    return { ws, frames, closed: () => closed };
  };
  try {
    // Live, the frame waits in the socket until the next ping finds it there and cuts the connection.
    const slow = await connect(2);
    await expect.poll(() => feed.live.size).toBe(1);
    slow.ws.pause();
    // Windows takes one send of any size off the socket's hands at once, so there only a second one waits.
    const sends = process.platform === "win32" ? 2 : 1;
    for (const writer of feed.live) for (let sent = 0; sent < sends; sent++) writer.send("bot", JSON.stringify(big(large)), "s:2");
    await expect.poll(() => feed.live.size, { timeout: 10_000 }).toBe(0);
    slow.ws.terminate();
    const back = await connect(1);
    await expect.poll(() => back.frames.filter(frame => frame.kind === "ping").length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
    expect(back.frames[0]).toMatchObject({ kind: "hello", resumed: false });
    expect(back.frames.some(frame => frame.kind === "bot")).toBe(false);
    expect(back.closed()).toBe(false);
    back.ws.terminate();
  } finally { await feed.close(); }
}, 30_000);
