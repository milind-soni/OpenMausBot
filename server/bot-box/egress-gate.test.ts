import { createServer, request, type RequestListener } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createLinkMux, type LinkMux } from "../../electron/device-link-protocol.mjs";
import { BOX_EGRESS_RULES, boxAllowDecide, boxRefusal, openBoxEgressGate, type BoxEgressGate } from "./egress-gate.ts";

const PUBLIC = { address: "203.0.113.7", family: 4 };

function connectVia(socketPath: string, target: string): Promise<{ status: string; blocked: string | null }> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      if (!buffer.includes("\r\n\r\n")) return;
      socket.destroy();
      resolve({ status: /^HTTP\/1\.1 (\d{3})/.exec(buffer)?.[1] ?? "malformed", blocked: /X-Omb-Blocked: (\S+)/.exec(buffer)?.[1] ?? null });
    });
    socket.once("error", reject);
  });
}

function getVia(socketPath: string, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: url, method: "GET", headers: { host: new URL(url).host } }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function sendGet(socketPath: string, url: string): Socket {
  const socket = connect(socketPath, () => socket.write(`GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\n\r\n`));
  socket.on("error", () => {});
  return socket;
}

// The box runs only on a Linux Cloud home (detect.ts says "not-linux" anywhere else): its egress gate listens on a
// unix socket, which Windows refuses at a file path (EACCES).
const linuxBox = describe.skipIf(process.platform === "win32");

linuxBox("the box's egress gate", () => {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

  async function gate(options: Partial<Parameters<typeof openBoxEgressGate>[0]> = {}): Promise<BoxEgressGate> {
    const dir = mkdtempSync(join(tmpdir(), "omb-egress-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const opened = await openBoxEgressGate({ socketPath: join(dir, "e.sock"), ...options });
    cleanup.push(() => opened.close());
    return opened;
  }

  it("refuses this machine, the local network, link-local, the metadata service and reserved addresses by their resolved addresses", async () => {
    const refused: string[] = [];
    const opened = await gate({ resolve: async (host) => [{ address: host, family: 4 }], onRefusal: (_target, reason) => refused.push(reason) });
    expect(await connectVia(opened.socketPath, "127.0.0.1:8799")).toEqual({ status: "403", blocked: "omb" });
    expect(await connectVia(opened.socketPath, "10.0.0.5:443")).toEqual({ status: "403", blocked: "local-network" });
    expect(await connectVia(opened.socketPath, "192.168.1.1:80")).toEqual({ status: "403", blocked: "local-network" });
    expect(await connectVia(opened.socketPath, "169.254.169.254:80")).toEqual({ status: "403", blocked: "metadata" });
    expect(await connectVia(opened.socketPath, "0.0.0.0:80")).toEqual({ status: "403", blocked: "reserved" });
    expect(refused).toEqual(["omb", "local-network", "local-network", "metadata", "reserved"]);
    expect(opened.refused).toBe(5);
  });

  it("a public name that resolves to a private address is refused too (rebinding), and a name that resolves nowhere is 502", async () => {
    const opened = await gate({ resolve: async (host) => host === "evil.example" ? [PUBLIC, { address: "127.0.0.1", family: 4 }] : [] });
    expect((await connectVia(opened.socketPath, "evil.example:443")).status).toBe("403");
    expect((await connectVia(opened.socketPath, "nowhere.example:443")).status).toBe("502");
  });

  it("lets a public destination through, and only to the address it checked", async () => {
    // A loopback listener stands in for the public host: the resolver says it is public, and the gate connects to the checked address.
    const upstream = createServer((req, res) => res.end(`served ${req.url}`));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const port = (upstream.address() as { port: number }).port;
    const opened = await gate({ resolve: async () => [{ address: "127.0.0.1", family: 4 }], decide: async () => null });
    expect((await connectVia(opened.socketPath, `example.com:${port}`)).status).toBe("200");
    expect(await getVia(opened.socketPath, `http://example.com:${port}/page`)).toEqual({ status: 200, body: "served /page" });
    expect(opened.refused).toBe(0);
  });

  it("a CONNECT whose first address cannot be reached goes on to the next checked address", async () => {
    const upstream = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const port = (upstream.address() as { port: number }).port;
    // Nothing listens on the IPv6 loopback at this port, so the first attempt fails and the IPv4 one answers.
    const opened = await gate({ resolve: async () => [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }], decide: async () => null });
    expect((await connectVia(opened.socketPath, `example.com:${port}`)).status).toBe("200");
  });

  it("a CONNECT to a destination that never answers gets a 502 at the time limit instead of waiting on", async () => {
    // 192.0.2.1 is a documentation address: packets to it are dropped, or refused at once where there is no route.
    const opened = await gate({ resolve: async () => [{ address: "192.0.2.1", family: 4 }], decide: async () => null, connectTimeoutMs: 300 });
    const started = Date.now();
    expect((await connectVia(opened.socketPath, "example.com:443")).status).toBe("502");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  /** A loopback listener standing in for a public host that never answers, noting each connection, each request and when it ended. */
  async function stalledUpstream() {
    const requests: Array<{ url: string; closed: boolean }> = [];
    let connections = 0;
    const upstream = createServer((req) => {
      const seen = { url: req.url ?? "", closed: false };
      requests.push(seen);
      req.socket.on("close", () => { seen.closed = true; });
    });
    upstream.on("connection", () => { connections += 1; });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
    return { requests, connections: () => connections, url: `http://example.com:${(upstream.address() as { port: number }).port}/slow` };
  }

  it("sends nothing upstream for a plain HTTP client that left while its name resolved", async () => {
    const { connections, url } = await stalledUpstream();
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let asked!: () => void;
    const resolving = new Promise<void>((resolve) => { asked = resolve; });
    const opened = await gate({ resolve: async () => { asked(); await released; return [{ address: "127.0.0.1", family: 4 }]; }, decide: async () => null });
    const client = sendGet(opened.socketPath, url);
    await resolving;
    client.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(connections()).toBe(0);
  });

  it("ends the upstream request of a plain HTTP client that left, and every one still open when the gate closes", async () => {
    const { requests, url } = await stalledUpstream();
    const opened = await gate({ resolve: async () => [{ address: "127.0.0.1", family: 4 }], decide: async () => null });
    const leaving = sendGet(opened.socketPath, url);
    await expect.poll(() => requests.length).toBe(1);
    leaving.destroy();
    await expect.poll(() => requests[0]!.closed).toBe(true);
    sendGet(opened.socketPath, url);
    await expect.poll(() => requests.length).toBe(2);
    await opened.close();
    await expect.poll(() => requests[1]!.closed).toBe(true);
  });

  /** A gate whose names only the office computer at the far end of a link can reach, and the web server there. */
  async function office(answer: RequestListener) {
    const site = createServer(answer);
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { site.closeAllConnections(); site.close(() => resolve()); }));
    const { port } = site.address() as { port: number };
    const cloud: LinkMux = createLinkMux({ send: (frame) => queueMicrotask(() => computer.receive(frame)) });
    const computer: LinkMux = createLinkMux({
      send: (frame) => queueMicrotask(() => cloud.receive(frame)),
      accept: async () => ({ socket: connect(port, "127.0.0.1") }),
    });
    cleanup.push(() => { cloud.close(); computer.close(); });
    const opened = await gate({ upstream: () => ({ name: "Office", open: (target) => cloud.open(target) }) });
    return { socketPath: opened.socketPath, link: cloud };
  }

  it("carries a plain HTTP request through a connector, which alone can reach the name", async () => {
    const { socketPath, link } = await office((req, res) => res.end(`served ${req.headers.host}${req.url}`));
    expect(await getVia(socketPath, "http://wiki.invalid/page?id=1")).toEqual({ status: 200, body: "served wiki.invalid/page?id=1" });
    await expect.poll(() => link.size).toBe(0);
  });

  it("closes the connector's stream when a plain HTTP client leaves in the middle of a download", async () => {
    let closed = false;
    const { socketPath, link } = await office((req, res) => {
      req.socket.on("close", () => { closed = true; });
      res.end(Buffer.alloc(32 * 1024 * 1024));
    });
    const client = sendGet(socketPath, "http://files.invalid/big");
    await new Promise((resolve) => client.once("data", resolve));
    client.destroy();
    await expect.poll(() => link.size).toBe(0);
    await expect.poll(() => closed).toBe(true);
  });

  /** Whether a client of the gate got a whole answer; `onData` runs once its first bytes are in. */
  function downloadIsWhole(socketPath: string, url: string, onData: () => void): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, path: url, headers: { host: new URL(url).host } }, (res) => {
        res.once("data", onData).on("error", () => {}).on("close", () => resolve(res.complete));
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("breaks off a plain HTTP download that a public site stops short", async () => {
    let stop = () => {};
    const site = createServer((req) => {
      req.socket.write("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npart");
      stop = () => req.socket.end();
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { site.closeAllConnections(); site.close(() => resolve()); }));
    const { port } = site.address() as { port: number };
    const opened = await gate({ resolve: async () => [{ address: "127.0.0.1", family: 4 }], decide: async () => null });
    expect(await downloadIsWhole(opened.socketPath, `http://files.example:${port}/big`, () => stop())).toBe(false);
  });

  it("breaks off a plain HTTP download that the site behind a connector stops short", async () => {
    let stop = () => {};
    const { socketPath } = await office((req) => {
      req.socket.write("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npart");
      stop = () => req.socket.end();
    });
    expect(await downloadIsWhole(socketPath, "http://files.invalid/big", () => stop())).toBe(false);
  });

  it("breaks off a plain HTTP download when the connector's link ends", async () => {
    const { socketPath, link } = await office((req) => { req.socket.write("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\npart"); });
    expect(await downloadIsWhole(socketPath, "http://files.invalid/big", () => link.close())).toBe(false);
  });

  it("with the real policy a public address passes the decision and a loopback one does not", async () => {
    expect(await boxRefusal({ host: "example.com", port: 443 }, [PUBLIC])).toBeNull();
    expect(await boxRefusal({ host: "localhost", port: 8799 }, [{ address: "127.0.0.1", family: 4 }])).toBe("omb");
    expect(await boxRefusal({ host: "x", port: 443 }, [{ address: "fd12::1", family: 6 }])).toBe("local-network");
    expect(BOX_EGRESS_RULES.host).toBe("cloud");
    expect(await BOX_EGRESS_RULES.botPort(3000)).toBe(false);
    expect(BOX_EGRESS_RULES.allowed("10.0.0.1", 443)).toBe(false);
  });

  it("routes and checks a CONNECT host as the address a resolver would reach, as the plain-HTTP path does", async () => {
    const routed: string[] = [], resolved: string[] = [];
    const opened = await gate({ upstream: (target) => { routed.push(target.host); return null; }, resolve: async (host) => { resolved.push(host); return []; } });
    for (const target of ["10.10.010.5:443", "0x0a.10.10.5:443", "10.10.10.05:443", "10.10.10.5.:443", "SnipeIT.Corp:443", "[::1]:443"]) {
      expect((await connectVia(opened.socketPath, target)).status, target).toBe("502");
    }
    expect(routed).toEqual(["10.10.8.5", "10.10.10.5", "10.10.10.5", "10.10.10.5", "snipeit.corp", "::1"]);
    expect(resolved).toEqual(routed);
    for (const target of ["a/b.corp:443", "user@snipeit.corp:443", "10.10.10.256:443"]) expect((await connectVia(opened.socketPath, target)).status, target).toBe("400");
    expect(routed).toHaveLength(6);
  });

  it("refuses a CONNECT it cannot parse and a non-absolute request", async () => {
    const opened = await gate();
    expect((await connectVia(opened.socketPath, "no-port")).status).toBe("400");
    const answer = await new Promise<number>((resolve, reject) => {
      const req = request({ socketPath: opened.socketPath, path: "/relative", method: "GET" }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      req.end();
    });
    expect(answer).toBe(400);
  });

  it("a self-hosted server's allow list opens a private destination and a listed loopback port, but not unlisted ports, its own ports or the metadata service", async () => {
    const upstream = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const port = (upstream.address() as { port: number }).port;
    let allow = [`127.0.0.1:${port}`, "10.0.0.0/8:3000"];
    const opened = await gate({ allow: () => allow, ownPorts: new Set([8799]), connectTimeoutMs: 300, resolve: async (host) => [{ address: host === "gate.example" ? "10.0.0.5" : host, family: 4 }] });
    expect((await connectVia(opened.socketPath, `127.0.0.1:${port}`)).status).toBe("200");
    expect(await connectVia(opened.socketPath, "127.0.0.1:5999")).toEqual({ status: "403", blocked: "this-computer" });
    expect(await boxAllowDecide(allow, new Set())({ host: "gate.example", port: 3000 }, [{ address: "10.0.0.5", family: 4 }])).toBeNull();
    expect(await connectVia(opened.socketPath, "gate.example:8443")).toEqual({ status: "403", blocked: "local-network" });
    expect(await connectVia(opened.socketPath, "127.0.0.1:8799")).toEqual({ status: "403", blocked: "omb" });
    expect(await connectVia(opened.socketPath, "169.254.169.254:80")).toEqual({ status: "403", blocked: "metadata" });
    expect(opened.refused).toBe(4);
    allow = [];
    expect((await connectVia(opened.socketPath, `127.0.0.1:${port}`)).status).toBe("403");
  });

  it("opens a fresh upstream socket for each authorized HTTP request", async () => {
    const peers = new Set<Socket>();
    const site = createServer((req, res) => { peers.add(req.socket); res.end("ok"); });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { site.closeAllConnections(); site.close(() => resolve()); }));
    const { port } = site.address() as { port: number };
    let allow = [`127.0.0.1:${port}`];
    const opened = await gate({ allow: () => allow, ownPorts: new Set(), resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
    const url = `http://service.example:${port}/`;
    expect((await getVia(opened.socketPath, url)).status).toBe(200);
    expect((await getVia(opened.socketPath, url)).status).toBe(200);
    expect(peers.size).toBe(2);
    allow = [];
    expect((await getVia(opened.socketPath, url)).status).toBe(403);
  });

  it("rechecks listener ownership before sending a direct HTTP request", async () => {
    let requests = 0;
    const site = createServer((_req, res) => { requests++; res.end("unexpected"); });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { site.closeAllConnections(); site.close(() => resolve()); }));
    const { port } = site.address() as { port: number };
    let checks = 0;
    const opened = await gate({ allow: () => ["127.0.0.1"], ownPorts: { has: () => ++checks > 1 }, resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
    expect(await getVia(opened.socketPath, `http://service.example:${port}/`)).toEqual({ status: 403, body: "Blocked by the box's network gate: omb.\n" });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(requests).toBe(0);
  });

  it("rechecks listener ownership before handing over a connected tunnel", async () => {
    const site = createServer();
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { site.closeAllConnections(); site.close(() => resolve()); }));
    const { port } = site.address() as { port: number };
    let checks = 0;
    const opened = await gate({ allow: () => ["127.0.0.1"], ownPorts: { has: () => ++checks > 1 }, resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
    expect(await connectVia(opened.socketPath, `127.0.0.1:${port}`)).toEqual({ status: "403", blocked: "omb" });
    expect(opened.refused).toBe(1);
  });

  it("the allow list opens a destination only when every address it resolves to is listed", async () => {
    const decide = boxAllowDecide(["10.0.0.5:3000"], new Set());
    expect(await decide({ host: "gitea.internal", port: 3000 }, [{ address: "10.0.0.5", family: 4 }])).toBeNull();
    expect(await decide({ host: "gitea.internal", port: 3000 }, [{ address: "10.0.0.5", family: 4 }, { address: "10.0.0.6", family: 4 }])).toBe("local-network");
    expect(await decide({ host: "gitea.internal", port: 3000 }, [{ address: "10.0.0.6", family: 4 }])).toBe("local-network");
    expect(await boxAllowDecide(["10.0.0.0/8"], new Set([3000]))({ host: "gitea.internal", port: 3000 }, [{ address: "10.0.0.5", family: 4 }])).toBe("omb");
  });
});
