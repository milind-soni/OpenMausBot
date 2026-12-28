import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { makeTestTls, type TestTls } from "../../server/testing/test-tls.ts";
import { postLicence, publicAddress, readAnswer, renewalUrl } from "./renewal-fetch.ts";

const LICENCE = "omb1.e30.c2ln";

describe("where a renewal may connect", () => {
  it("public addresses only", () => {
    for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700::1111", "::ffff:8.8.8.8"]) expect(publicAddress(address), address).toBe(true);
    for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
      "::1", "::", "fe80::1", "fd00::1", "fc00::5", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "2001:db8::1", "not an address",
      // Prefixes that carry an IPv4 address inside, site-local, and IPv4-compatible.
      "64:ff9b::a00:1", "64:ff9b::7f00:1", "64:ff9b:1::1", "2002:a00:1::1", "2002:7f00:1::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "fec0::1", "::10.0.0.1", "::127.0.0.1", "::8.8.8.8"]) {
      expect(publicAddress(address), address).toBe(false);
    }
  });
  it("https URLs only, with nothing but an address", () => {
    expect(renewalUrl("https://cloud.example.test/api/cloud/licence/refresh")).toBeInstanceOf(URL);
    for (const raw of ["http://cloud.example.test/x", "ftp://cloud.example.test/x", "https://u:p@cloud.example.test/x", "https://cloud.example.test/x#y", "nope"]) expect(typeof renewalUrl(raw), raw).toBe("string");
  });
  it("refuses before connecting: http, a private or loopback literal, a name that resolves to a private address", async () => {
    let resolved = 0;
    const resolve = async (name: string) => { resolved++; return name === "mixed.example.test" ? [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.5", family: 4 }] : [{ address: "169.254.169.254", family: 4 }]; };
    expect(await postLicence("http://cloud.example.test/x", LICENCE, { resolve })).toMatchObject({ kind: "unreachable", why: "the refresh address is not https" });
    for (const raw of ["https://127.0.0.1/x", "https://[::1]/x", "https://10.0.0.1/x"]) expect(await postLicence(raw, LICENCE, { resolve }), raw).toMatchObject({ kind: "unreachable", why: "the refresh address is not a public address" });
    expect(resolved).toBe(0);
    expect(await postLicence("https://metadata.example.test/x", LICENCE, { resolve })).toMatchObject({ kind: "unreachable", why: "metadata.example.test resolves to an address that is not public" });
    expect(await postLicence("https://mixed.example.test/x", LICENCE, { resolve })).toMatchObject({ kind: "unreachable", why: "mixed.example.test resolves to an address that is not public" });
  });
});

describe("reading the answer", () => {
  it("a refusal only when the endpoint says so; anything else is unreachable", () => {
    expect(readAnswer('{"status":"current"}')).toEqual({ kind: "answered", answer: { status: "current" } });
    expect(readAnswer('{"status":"newer","licence":"omb1.a.b"}')).toEqual({ kind: "answered", answer: { status: "newer", licence: "omb1.a.b" } });
    expect(readAnswer('{"status":"refused","reason":"blocked"}')).toEqual({ kind: "answered", answer: { status: "refused", reason: "blocked" } });
    for (const text of ["", "<html>", "[]", "null", '{"status":"refused"}', '{"status":"refused","reason":"Not Found!"}', '{"status":"newer"}', '{"status":"ok"}', '{"error":"Not found."}']) {
      expect(readAnswer(text).kind, text).toBe("unreachable");
    }
  });
});

// A real https server on loopback with a throwaway certificate (where openssl runs), reached with private addresses allowed
// for the test only: the connection, the bytes sent, redirects, size and time limits.
let dir: string;
let tls: TestTls | undefined;
let server: Server;
let base: string;
const seen: { method?: string; url?: string; headers: IncomingMessage["headers"]; body: string }[] = [];
let respond: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => res.end();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-renewal-tls-"));
  tls = makeTestTls(dir);
  if (!tls) return;
  server = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") }); respond(req, res); });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `https://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (tls) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!makeTestTls)("over https", () => {
  const local = () => ({ ca: tls!.cert, allowPrivate: true, resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
  it("sends the licence and nothing else, and reads the answer", async (context) => {
    if (!tls) return context.skip();
    seen.length = 0;
    respond = (_req, res) => { res.setHeader("content-type", "application/json"); res.end('{"status":"newer","licence":"omb1.new.sig"}'); };
    expect(await postLicence(`${base}/api/cloud/licence/refresh`, LICENCE, local())).toMatchObject({ kind: "answered", answer: { status: "newer", licence: "omb1.new.sig" }, serverDate: expect.any(Number) });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/api/cloud/licence/refresh", body: LICENCE });
    // No user agent, cookie or anything about this server: the headers a POST of text needs, and no more.
    expect(Object.keys(seen[0]!.headers).sort()).toEqual(["accept", "connection", "content-length", "content-type", "host"]);
  });
  it("allows a connected issuer the remaining response budget without replaying the request", async (context) => {
    if (!tls) return context.skip();
    seen.length = 0;
    const received = new Promise<ServerResponse>((done) => { respond = (_req, res) => done(res); });
    // The deadlines run on a clock only this test moves: a slow machine cannot use them up.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const asked = postLicence(base + "/x", LICENCE, {
        ...local(), timeoutMs: 20_000,
        resolve: async () => [{ address: "127.0.0.1", family: 4 }, { address: "127.0.0.2", family: 4 }],
      });
      const res = await received;
      // Past the first address's half of the budget (10 seconds), short of the whole.
      vi.advanceTimersByTime(15_000);
      res.end('{"status":"current"}');
      expect(await asked).toMatchObject({ kind: "answered", answer: { status: "current" } });
      expect(seen).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not follow a redirect, to its own host or another", async (context) => {
    if (!tls) return context.skip();
    seen.length = 0;
    for (const location of [`${base}/elsewhere`, "https://other.example.test/x"]) {
      respond = (_req, res) => { res.statusCode = 302; res.setHeader("location", location); res.end(); };
      expect(await postLicence(`${base}/api/cloud/licence/refresh`, LICENCE, local())).toMatchObject({ kind: "unreachable", why: "the refresh address answered 302 (a redirect, not followed)" });
    }
    expect(seen.map((item) => item.url)).toEqual(["/api/cloud/licence/refresh", "/api/cloud/licence/refresh"]);
  });
  it("an error status, a huge answer and a slow answer are unreachable", async (context) => {
    if (!tls) return context.skip();
    for (const status of [404, 429, 500, 503]) {
      respond = (_req, res) => { res.statusCode = status; res.end('{"status":"refused","reason":"unknown"}'); };
      expect(await postLicence(`${base}/x`, LICENCE, local()), String(status)).toMatchObject({ kind: "unreachable", why: `the refresh address answered ${status}` });
    }
    respond = (_req, res) => { res.end(`{"status":"current","pad":"${"x".repeat(100_000)}"}`); };
    expect(await postLicence(`${base}/x`, LICENCE, local())).toMatchObject({ kind: "unreachable", why: "the refresh address answered with too much" });
    respond = (_req, res) => { res.write('{"status":'); };
    expect(await postLicence(`${base}/x`, LICENCE, { ...local(), timeoutMs: 1_500 })).toMatchObject({ kind: "unreachable", why: "no answer within 2 seconds" });
  }, 60_000);
  it("refuses a certificate it does not trust", async (context) => {
    if (!tls) return context.skip();
    respond = (_req, res) => res.end('{"status":"current"}');
    expect(await postLicence(`${base}/x`, LICENCE, { allowPrivate: true, resolve: async () => [{ address: "127.0.0.1", family: 4 }] })).toMatchObject({ kind: "unreachable" });
  });
});

// The network failing in every way a customer's may: never a throw, never an uncaught socket error (which the server's crash
// guard would treat as fatal), always "unreachable".
describe("when the network fails", () => {
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => { uncaught.push(error); };
  beforeAll(() => { process.on("uncaughtException", onUncaught); });
  afterAll(() => { process.off("uncaughtException", onUncaught); });
  const settle = () => new Promise((done) => setTimeout(done, 200));
  const via = (address: string, extra: object = {}) => ({ allowPrivate: true, timeoutMs: 3_000, resolve: async () => [{ address, family: address.includes(":") ? 6 : 4 }], ...extra });

  it("no route to the resolved address (the case that crashed a server before): unreachable, nothing uncaught", async () => {
    for (const address of ["100::1", "0.0.0.1"]) {
      let reply: unknown;
      await expect((async () => { reply = await postLicence("https://renew.example.test/x", LICENCE, via(address)); })()).resolves.toBeUndefined();
      expect(reply, address).toMatchObject({ kind: "unreachable" });
    }
    await settle();
    expect(uncaught).toEqual([]);
  }, 60_000);

  async function tcp(onConnection: (socket: import("node:net").Socket) => void): Promise<{ server: TcpServer; port: number }> {
    const server = createTcpServer(onConnection);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return { server, port: (server.address() as AddressInfo).port };
  }
  const close = (server: TcpServer) => new Promise<void>((done) => server.close(() => done()));

  it("refused, reset and half-open connections: unreachable, nothing uncaught", async () => {
    // Refused: a port nobody listens on.
    const closed = await tcp(() => {});
    await close(closed.server);
    expect(await postLicence(`https://renew.example.test:${closed.port}/x`, LICENCE, via("127.0.0.1"))).toMatchObject({ kind: "unreachable", why: "the connection failed (ECONNREFUSED)" });
    // Reset: accepted, then torn down at once.
    const reset = await tcp((socket) => socket.resetAndDestroy());
    expect(await postLicence(`https://renew.example.test:${reset.port}/x`, LICENCE, via("127.0.0.1"))).toMatchObject({ kind: "unreachable" });
    await close(reset.server);
    // Half-open: accepted, never a TLS answer.
    const held: import("node:net").Socket[] = [];
    const silent = await tcp((socket) => { held.push(socket); socket.on("error", () => {}); });
    expect(await postLicence(`https://renew.example.test:${silent.port}/x`, LICENCE, via("127.0.0.1", { timeoutMs: 1_500 }))).toMatchObject({ kind: "unreachable", why: "no answer within 2 seconds" });
    for (const socket of held) socket.destroy();
    await close(silent.server);
    // A name that never resolves within the deadline.
    expect(await postLicence("https://renew.example.test/x", LICENCE, { timeoutMs: 1_200, resolve: () => new Promise(() => {}) })).toMatchObject({ kind: "unreachable", why: "no answer within 1 seconds" });
    // A resolver that throws.
    expect(await postLicence("https://renew.example.test/x", LICENCE, { resolve: () => { throw new Error("no resolver"); } })).toMatchObject({ kind: "unreachable" });
    await settle();
    expect(uncaught).toEqual([]);
  }, 60_000);

  it("tries the next address when the connection to one fails", async (context) => {
    if (!tls) return context.skip();
    respond = (_req, res) => res.end('{"status":"current"}');
    const port = new URL(base).port;
    const reply = await postLicence(`https://localhost:${port}/x`, LICENCE, { ca: tls.cert, allowPrivate: true, timeoutMs: 5_000, resolve: async () => [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }] });
    expect(reply).toMatchObject({ kind: "answered", answer: { status: "current" } });
    await settle();
    expect(uncaught).toEqual([]);
  }, 60_000);
});
