import { createServer, type Server } from "node:http";

import { afterEach, expect, it } from "vitest";

import { relayFetch } from "./connector-relay-fetch.ts";

let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => { server!.closeAllConnections(); server!.close(() => resolve()); });
  server = undefined;
});

/** A harness that answers only after `delayMs`, as one whose call waits on the person's approval card. */
async function slowHarness(delayMs: number): Promise<string> {
  server = createServer((_req, res) => { setTimeout(() => res.end("{\"ok\":true}"), delayMs); });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
}

it("waits as long as the relay allows for an answer to start, where a shorter quiet limit gives up", async () => {
  const url = await slowHarness(2_500);
  const short = await relayFetch(url, { method: "POST", body: "{}" }, 1_000).then(() => "answered", (error: Error) => error.message);
  expect(short).toBe("fetch failed");
  const response = await relayFetch(url, { method: "POST", body: "{}" }, 10 * 60_000);
  expect(await response.json()).toEqual({ ok: true });
});

it("never follows a redirect: the harness's key must not reach whatever address a 3xx names", async () => {
  let reached = false;
  const capture = createServer((_req, res) => { reached = true; res.end("{}"); });
  await new Promise<void>((resolve) => capture.listen(0, "127.0.0.1", resolve));
  const target = `http://127.0.0.1:${(capture.address() as { port: number }).port}/elsewhere`;
  server = createServer((_req, res) => { res.writeHead(302, { location: target }); res.end(); });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  try {
    await relayFetch(url, { method: "POST", body: "{}" }, 10_000).then(() => null, (error: Error) => error);
    expect(reached).toBe(false);
  } finally {
    await new Promise<void>((resolve) => capture.close(() => resolve()));
  }
});
