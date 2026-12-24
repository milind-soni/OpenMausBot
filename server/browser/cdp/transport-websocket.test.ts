import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { CdpConnection } from "./connection.ts";
import { webSocketTransport } from "./transport.ts";

it.each([false, true])("reads DevTools replies and events from a WebSocket with binary=%s", async (binary) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  server.on("connection", socket => socket.on("message", data => {
    const request = JSON.parse(data.toString()) as { id: number };
    socket.send(JSON.stringify({ id: request.id, result: { product: "Chrome/fixture" } }), { binary });
    socket.send(JSON.stringify({ method: "Browser.downloadWillBegin", params: { suggestedFilename: "报告🐭.pdf" } }), { binary });
  }));
  await once(server, "listening");
  let connection: CdpConnection | undefined;
  try {
    const transport = await webSocketTransport(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
    connection = new CdpConnection(transport, { defaultTimeoutMs: 2_000 });
    const event = connection.root.waitFor("Browser.downloadWillBegin", { timeoutMs: 2_000 });
    await Promise.all([
      expect(connection.root.send("Browser.getVersion")).resolves.toEqual({ product: "Chrome/fixture" }),
      expect(event).resolves.toEqual({ suggestedFilename: "报告🐭.pdf" }),
    ]);
  } finally {
    connection?.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
