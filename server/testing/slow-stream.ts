import { createServer, get, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate as turn, setTimeout as sleep } from "node:timers/promises";

/** One reply over real sockets, whose reader takes nothing until `read()`. */
export async function slowStream() {
  let opened!: (res: ServerResponse) => void;
  const response = new Promise<ServerResponse>((resolve) => { opened = resolve; });
  const server = createServer((_req, res) => opened(res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let text = "";
  const reply = new Promise<IncomingMessage>((resolve) => {
    const request = get({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, agent: false }, resolve);
    request.on("error", () => {});
  });
  const res = await response;
  return {
    res,
    /** Calls `write` until the reply asks its writer to wait for the reader. */
    async fill(write: () => void) {
      for (let i = 0; i < 2_000; i++) {
        write();
        await turn();
        if (!res.writableNeedDrain) continue;
        await sleep(50); // it may only be on its way
        if (res.writableNeedDrain && res.writableLength > 0) return;
      }
      throw new Error("the sockets took everything");
    },
    async read() {
      const incoming = await reply;
      incoming.on("error", () => {});
      incoming.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
    },
    text: () => text,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** More bytes than a reply takes before it asks for a wait, in fewer characters than that. */
export const LONG_TEXT = "語".repeat(process.platform === "win32" ? 6_000 : 25_000);
/** As much of it as a browser can hold in its tabs' titles. */
export const LONG_TABS = Array.from({ length: process.platform === "win32" ? 15 : 100 }, (_, i) => ({ tabId: `t${i + 1}`, title: "語".repeat(500), url: "https://example.com/", active: i === 0 }));
