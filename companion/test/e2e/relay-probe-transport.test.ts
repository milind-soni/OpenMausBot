import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import { RelayClient, RELAY_PROTOCOL } from "../../src/e2e/relay-client.ts";

it("releases silent primary probe transports without waiting for a Close reply", async () => {
  const primary = createServer();
  const fallback = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const recovered = new WebSocketServer({ noServer: true });
  const sockets = new Set<Duplex>();
  let recover = false;
  let authentications = 0;
  let attempts = 0;
  let upgraded = 0;
  primary.on("upgrade", (request, socket, head) => {
    if (recover) {
      recovered.handleUpgrade(request, socket, head, (connected) => {
        connected.on("message", (data) => {
          if ((JSON.parse(String(data)) as { t: string }).t !== "auth") return;
          authentications += 1;
          connected.send(JSON.stringify({ t: "hello" }));
        });
      });
      return;
    }
    if (++attempts === 1) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("end", () => socket.end());
    socket.on("data", () => {});
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${RELAY_PROTOCOL}\r\n\r\n`);
    upgraded += 1;
  });
  fallback.on("connection", (socket) => socket.on("message", (data) => {
    if ((JSON.parse(String(data)) as { t: string }).t === "auth") socket.send(JSON.stringify({ t: "hello" }));
  }));
  await Promise.all([
    new Promise<void>((resolve) => primary.listen(0, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => fallback.on("listening", resolve)),
  ]);
  const port = (server: { address(): unknown }) => (server.address() as AddressInfo).port;
  const client = new RelayClient({
    nodes: ["primary", "fallback"], token: "grant", admissionSet: () => [],
    accept: () => null, tokenRejected: () => {}, random: () => 0.5,
    baseUrl: (node) => `ws://127.0.0.1:${node === "primary" ? port(primary) : port(fallback)}`,
    timing: { backoffMs: [0], helloTimeoutMs: 250, firstNodeRetryMs: 50 },
  });
  try {
    client.start();
    await vi.waitFor(() => expect(upgraded).toBeGreaterThanOrEqual(3), { timeout: 5_000 });
    expect(sockets.size).toBeLessThanOrEqual(1);
    expect(client.node).toBe("fallback");
    recover = true;
    await vi.waitFor(() => expect(client.node).toBe("primary"), { timeout: 5_000 });
    client.setToken("renewed");
    client.checkAlive();
    await vi.waitFor(() => expect(authentications).toBe(3));
    client.stop();
    await vi.waitFor(() => {
      expect(sockets.size).toBe(0);
      expect(recovered.clients.size).toBe(0);
    });
  } finally {
    client.stop();
    for (const socket of sockets) socket.destroy();
    for (const socket of fallback.clients) socket.terminate();
    for (const socket of recovered.clients) socket.terminate();
    await Promise.all([
      new Promise<void>((resolve) => primary.close(() => resolve())),
      new Promise<void>((resolve) => fallback.close(() => resolve())),
      new Promise<void>((resolve) => recovered.close(() => resolve())),
    ]);
  }
});
