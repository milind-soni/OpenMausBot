// An upload may take as long as it needs, but not stop, and not come a byte at a time.
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { paceUploads as onTheServer } from "../../server/body-deadline.ts";
import { createE2EOrigin } from "../src/e2e/origin.ts";
import { paceUploads as onTheCompanion } from "../src/upload-pace.ts";

const PACE = { windowMs: 1_500, bytes: 10_000 };
const PIECE = 5_000;
const close: Array<() => void> = [];
afterEach(() => { for (const end of close.splice(0)) end(); });

const answer = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
  let bytes = 0;
  req.on("data", (chunk: Buffer) => (bytes += chunk.length)).on("end", () => res.end(`got ${bytes}`));
};

async function overASocket(pace: (server: Server, pace: typeof PACE) => void) {
  const server = createServer({ connectionsCheckingInterval: 100 }, answer);
  pace(server, PACE);
  close.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  expect([server.requestTimeout, server.headersTimeout]).toEqual([0, 60_000]);
  return connect((server.address() as AddressInfo).port, "127.0.0.1");
}

const WAYS_IN = {
  "the companion": () => overASocket(onTheCompanion),
  "the server": () => overASocket(onTheServer),
  "an encrypted stream": () => {
    const origin = createE2EOrigin(answer, () => {}, { headersMs: 30_000, requestMs: PACE.windowMs, requestBytes: PACE.bytes });
    close.push(() => origin.close());
    return origin.connect({ peer: { kind: "device", id: "phone-1" }, route: "relay" });
  },
};

/** Sends `pieces` of `size` bytes, one every 250 ms, and resolves with the reply once the connection ends or it is whole. */
async function upload(way: keyof typeof WAYS_IN, declared: number, pieces: number, size: number) {
  const stream = await WAYS_IN[way]();
  const started = Date.now();
  let reply = "";
  const over = new Promise<void>((resolve) => {
    stream.on("data", (chunk: Buffer) => { reply += chunk; if (reply.includes("got ")) resolve(); });
    for (const event of ["end", "close", "error"]) stream.on(event, () => resolve());
  });
  stream.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${declared}\r\n\r\n`);
  let sent = 0;
  const timer = setInterval(() => (sent++ < pieces && stream.writable ? stream.write("x".repeat(size)) : clearInterval(timer)), 250);
  await over;
  clearInterval(timer);
  stream.destroy();
  return { reply, ms: Date.now() - started };
}

describe.each(Object.keys(WAYS_IN) as Array<keyof typeof WAYS_IN>)("an upload to %s", (way) => {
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
});
