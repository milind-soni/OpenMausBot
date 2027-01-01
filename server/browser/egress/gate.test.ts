// Adapted from pingdotgg/t3code@00cdceb1 apps/server/src/htmlRender/publicProxy.test.ts, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified: vitest in place of Effect, the policy is passed in,
// and refusals are reported.
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import type { NetworkInterfaceInfo } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LinkOpened } from "../../../electron/device-link-protocol.mjs";
import { connectChecked, familiesInTurn, gateChromeFlags, openGate, resolveTarget, type EgressGate, type GateTarget } from "./gate.ts";
import { ownAddresses, refusalFor, type EgressRules, type Refusal } from "./policy.ts";

// A public IPv4 address this machine holds, which no private range covers.
const OWN_PUBLIC_IPV4 = "198.51.100.7";
const interfaces = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
  ...NodeOS.networkInterfaces(),
  "omb-test": [{ address: OWN_PUBLIC_IPV4, netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: `${OWN_PUBLIC_IPV4}/24` }],
});

const serverRules: EgressRules = { host: "server", ownPort: () => false, botPort: async () => false, localNetwork: false, allowed: () => false };

const gates: EgressGate[] = [];
afterEach(async () => {
  for (const gate of gates.splice(0)) await gate.close();
});

async function gate(rules: EgressRules = serverRules, refusals: Array<[GateTarget, string]> = [], resolve?: (host: string) => Promise<Array<{ address: string; family: number }>>) {
  const opened = await openGate({
    decide: (target, addresses) => refusalFor(target, addresses, rules, ownAddresses(interfaces())),
    onRefusal: (target, reason) => refusals.push([target, reason]),
    ...(resolve ? { resolve } : {}),
  });
  gates.push(opened);
  return opened;
}

/** Sends a SOCKS5 greeting and CONNECT, and resolves with the reply code and the open socket. */
const connectThrough = (proxyPort: number, target: Buffer, version = 5) =>
  new Promise<{ code: number; socket: NodeNet.Socket }>((resolve) => {
    const socket = NodeNet.connect(proxyPort, "127.0.0.1", () => {
      socket.write(Buffer.from([5, 1, 0]));
      socket.write(Buffer.concat([Buffer.from([version, 1, 0]), target]));
    });
    // The proxy may reset a refused connection.
    socket.on("error", () => {});
    let received = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      // Method selection (2 bytes) then the 10-byte reply.
      if (received.length >= 12) { socket.off("data", onData); resolve({ code: received[3]!, socket }); }
    };
    socket.on("data", onData);
    socket.on("close", () => resolve({ code: received[3] ?? -1, socket }));
  });

const ipv4Target = (address: string, port: number) => {
  const target = Buffer.alloc(7);
  target[0] = 1;
  address.split(".").forEach((octet, index) => (target[1 + index] = Number(octet)));
  target.writeUInt16BE(port, 5);
  return target;
};

const ipv6Target = (address: string, port: number) => {
  const target = Buffer.alloc(19);
  target[0] = 4;
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  groups.forEach((group, index) => target.writeUInt16BE(Number.parseInt(group, 16), 1 + index * 2));
  target.writeUInt16BE(port, 17);
  return target;
};

/** `a.b.c.d` as the two hex groups of an IPv4-mapped IPv6 address. */
const toHexPair = (address: string) => {
  const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);
  return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
};

const domainTarget = (host: string, port: number) => {
  const name = Buffer.from(host, "latin1");
  const target = Buffer.alloc(4 + name.length);
  target[0] = 3;
  target[1] = name.length;
  name.copy(target, 2);
  target.writeUInt16BE(port, 2 + name.length);
  return target;
};

describe("browser connection deadlines", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function pending() {
    vi.useFakeTimers();
    vi.spyOn(NodeNet.Socket.prototype, "connect").mockImplementation(function (this: NodeNet.Socket) { return this; });
    const client = new NodeNet.Socket();
    const attempts: NodeNet.Socket[] = [];
    const result = connectChecked(443, [
      { family: 6, address: "2001:db8::1" }, { family: 4, address: "192.0.2.1" },
    ], socket => { attempts.push(socket); return socket; }, client);
    const status = vi.fn();
    void result.then(() => status("connected"), () => status("failed"));
    return { client, attempts, result, status };
  }

  it("ends unanswered connection attempts before a frame exhausts the page load budget", async () => {
    const { client, attempts, result, status } = pending();
    try {
      await vi.advanceTimersByTimeAsync(24_000);
      expect(attempts).toHaveLength(2);
      expect(status).toHaveBeenCalledWith("failed");
      await expect(result).rejects.toThrow("connect timed out");
      expect(attempts.every(socket => socket.destroyed)).toBe(true);
      expect(client.listenerCount("close")).toBe(0);
    } finally {
      client.destroy();
    }
  });

  it("keeps a successful connection open through a long response", async () => {
    const { client, attempts, result, status } = pending();
    try {
      await vi.advanceTimersByTimeAsync(7_000);
      expect(status).not.toHaveBeenCalled();
      const winner = attempts[1]!;
      winner.emit("connect");
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await result).toBe(winner);
      expect(attempts[0]!.destroyed).toBe(true);
      expect(winner.destroyed).toBe(false);
      expect(client.listenerCount("close")).toBe(0);
    } finally {
      for (const socket of attempts) socket.destroy();
      client.destroy();
    }
  });
});

describe("egress gate", () => {
  it("refuses loopback and private targets, by address or by name, and reports each", async () => {
    const refusals: Array<[GateTarget, string]> = [];
    const { port } = await gate(serverRules, refusals);
    const targets = [
      ipv4Target("127.0.0.1", 80),
      ipv4Target("10.1.2.3", 80),
      ipv4Target("169.254.169.254", 80),
      ipv4Target("198.18.0.1", 80),
      domainTarget("localhost", 80),
      // Chrome sends every host as a name, address literals included.
      domainTarget("127.0.0.1", 8799),
      domainTarget("::ffff:7f00:1", 8799),
      domainTarget("0.0.0.0", 8799),
      // IPv6 forms that carry a local IPv4 address: NAT64, 6to4, Teredo, and IPv4-compatible.
      ipv6Target("64:ff9b::7f00:1", 80),
      ipv6Target("64:ff9b::a00:1", 80),
      ipv6Target("2002:7f00:1::1", 80),
      ipv6Target("2001::1", 80),
      ipv6Target("::7f00:1", 80),
    ];
    for (const target of targets) {
      const { code, socket } = await connectThrough(port, target);
      socket.destroy();
      expect(code).toBe(2);
    }
    expect(refusals).toHaveLength(targets.length);
    expect(refusals[0]).toEqual([{ host: "127.0.0.1", port: 80 }, "this-computer"]);
    expect(refusals[2]).toEqual([{ host: "169.254.169.254", port: 80 }, "metadata"]);
    expect(refusals[6]).toEqual([{ host: "::ffff:7f00:1", port: 8799 }, "this-computer"]);
    // Port 0 is not a connection target.
    const { code, socket } = await connectThrough(port, ipv4Target("1.1.1.1", 0));
    socket.destroy();
    expect(code).toBe(7);
  });

  it("refuses every address this machine holds, even a public one", async () => {
    const { port } = await gate();
    const own = Object.values(interfaces())
      .flatMap((entries) => entries ?? [])
      .filter((entry) => !entry.internal && !entry.address.startsWith("fe80"));
    // IPv4 also as IPv4-mapped IPv6, which names the same host.
    const targets = own.flatMap((entry) => entry.family === "IPv6"
      ? [ipv6Target(entry.address, 80)]
      : [ipv4Target(entry.address, 80), ipv6Target(`::ffff:${toHexPair(entry.address)}`, 80), ipv6Target(`64:ff9b::${toHexPair(entry.address)}`, 80)]);
    expect(targets.length).toBeGreaterThanOrEqual(3);
    for (const target of targets) {
      const { code, socket } = await connectThrough(port, target);
      socket.destroy();
      expect(code).toBe(2);
    }
  });

  it("refuses a request with a wrong version byte", async () => {
    const { port } = await gate();
    const { code, socket } = await connectThrough(port, ipv4Target("1.1.1.1", 443), 4);
    socket.destroy();
    expect(code).toBe(7);
  });

  it("answers host-unreachable for a name that does not resolve", async () => {
    const refusals: Array<[GateTarget, string]> = [];
    const { port } = await gate(serverRules, refusals, async () => []);
    const { code, socket } = await connectThrough(port, domainTarget("nowhere.invalid", 443));
    socket.destroy();
    expect(code).toBe(4);
    expect(refusals).toEqual([]);
  });

  it("connects an allowed destination, passes the bytes sent early, and pipes both ways", async () => {
    const echo = NodeNet.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = (echo.address() as NodeNet.AddressInfo).port;
    try {
      const { port } = await gate({ ...serverRules, host: "desktop" });
      const socket = NodeNet.connect(port, "127.0.0.1");
      socket.on("error", () => {});
      const reply = new Promise<Buffer>((resolve) => {
        let received = Buffer.alloc(0);
        socket.on("data", (chunk: Buffer) => {
          received = Buffer.concat([received, chunk]);
          if (received.length >= 2 + 10 + 10) resolve(received);
        });
      });
      await new Promise<void>((resolve) => socket.once("connect", resolve));
      // Greeting, request and the first bytes in one write, as a TLS client does.
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), domainTarget("localhost", echoPort), Buffer.from("hello-gate")]));
      const received = await reply;
      expect(received[3]).toBe(0);
      expect(received.subarray(12).toString()).toBe("hello-gate");
      socket.destroy();
    } finally {
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
  });

  it("connects only to the addresses it checked, so a name that resolves elsewhere later changes nothing", async () => {
    let lookups = 0;
    // First answer public, then loopback: a rebinding name. The gate resolves once and checks what it connects to.
    const resolve = async () => (++lookups === 1 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "93.184.215.14", family: 4 }]);
    const refusals: Array<[GateTarget, string]> = [];
    const { port } = await gate({ ...serverRules, host: "desktop" }, refusals, resolve);
    const { code, socket } = await connectThrough(port, domainTarget("rebind.example", 8799));
    socket.destroy();
    expect(code).toBe(2);
    expect(lookups).toBe(1);
    expect(refusals).toEqual([[{ host: "rebind.example", port: 8799 }, "rebinding" satisfies Refusal]]);
  });

  it("routes allowed public destinations through the configured SOCKS5 upstream using the checked IP", async () => {
    const upstream = NodeNet.createServer((socket) => {
      let data = Buffer.alloc(0);
      let greeted = false;
      socket.on("data", (chunk) => {
        data = Buffer.concat([data, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
        if (!greeted && data.length >= 3 && data[0] === 5 && data[1] === 1) {
          socket.write(Buffer.from([5, 0]));
          data = data.subarray(3);
          greeted = true;
        }
        if (greeted && data.length >= 10 && data[0] === 5 && data[1] === 1) {
          expect([...data.subarray(4, 8)].join(".")).toBe("93.184.215.14");
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          socket.removeAllListeners("data");
        }
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const proxyPort = (upstream.address() as NodeNet.AddressInfo).port;
    const opened = await openGate({
      decide: async () => null,
      resolve: async () => [{ address: "93.184.215.14", family: 4 }],
      upstreamProxy: () => ({ host: "127.0.0.1", port: proxyPort }),
    });
    gates.push(opened);
    const { code, socket } = await connectThrough(opened.port, domainTarget("example.com", 443));
    socket.destroy();
    expect(code).toBe(0);
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it("buffers client bytes sent while the SOCKS5 upstream handshake is pending", async () => {
    const payload = Buffer.from("early browser bytes");
    let releaseGreeting!: () => void;
    let greetingReceived!: () => void;
    const handshakeHeld = new Promise<void>((resolve) => { greetingReceived = resolve; });
    const greetingReleased = new Promise<void>((resolve) => { releaseGreeting = resolve; });
    const upstream = NodeNet.createServer((socket) => {
      let data = Buffer.alloc(0);
      let greeted = false;
      let connected = false;
      socket.on("data", (chunk) => {
        data = Buffer.concat([data, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
        if (!greeted && data.length >= 3) {
          data = data.subarray(3);
          greeted = true;
          greetingReceived();
          void greetingReleased.then(() => socket.write(Buffer.from([5, 0])));
        }
        if (greeted && !connected && data.length >= 10 && data[0] === 5 && data[1] === 1) {
          data = data.subarray(10);
          connected = true;
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          socket.on("data", (bytes) => socket.write(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)));
        }
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const proxyPort = (upstream.address() as NodeNet.AddressInfo).port;
    const opened = await openGate({
      decide: async () => null,
      resolve: async () => [{ address: "93.184.215.14", family: 4 }],
      upstreamProxy: () => ({ host: "127.0.0.1", port: proxyPort }),
    });
    gates.push(opened);
    const socket = NodeNet.connect(opened.port, "127.0.0.1");
    socket.on("error", () => {});
    let received = Buffer.alloc(0);
    let resolveMethod!: () => void;
    let methodResolved = false;
    const methodReply = new Promise<void>((resolve) => { resolveMethod = resolve; });
    const response = new Promise<Buffer>((resolve) => {
      socket.on("data", (chunk) => {
        received = Buffer.concat([received, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
        if (!methodResolved && received.length >= 2) { methodResolved = true; resolveMethod(); }
        if (received.includes(payload)) resolve(received);
      });
    });
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), domainTarget("example.com", 443)]));
    await methodReply;
    await handshakeHeld;
    socket.write(payload);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    releaseGreeting();
    const bytes = await Promise.race([
      response,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("The proxy tunnel dropped client bytes sent during its handshake.")), 1_000)),
    ]);
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([5, 0]));
    expect(bytes.subarray(2, 12)).toEqual(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    expect(bytes.subarray(12)).toEqual(payload);
    socket.destroy();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it("preserves destination bytes sent with a SOCKS5 CONNECT reply", async () => {
    const first = Buffer.from("first-bytes");
    const upstream = NodeNet.createServer((socket) => {
      let data = Buffer.alloc(0);
      let greeted = false;
      socket.on("data", (chunk) => {
        data = Buffer.concat([data, chunk as Buffer]);
        if (!greeted && data.length >= 3) {
          data = data.subarray(3);
          greeted = true;
          socket.write(Buffer.from([5, 0]));
        }
        if (greeted && data.length >= 10 && data[0] === 5 && data[1] === 1) {
          socket.write(Buffer.concat([Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]), first]));
          socket.removeAllListeners("data");
        }
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const proxyPort = (upstream.address() as NodeNet.AddressInfo).port;
    const opened = await openGate({
      decide: async () => null,
      resolve: async () => [{ address: "93.184.215.14", family: 4 }],
      upstreamProxy: () => ({ host: "127.0.0.1", port: proxyPort }),
    });
    gates.push(opened);
    const socket = NodeNet.connect(opened.port, "127.0.0.1");
    socket.on("error", () => {});
    let received = Buffer.alloc(0);
    const response = new Promise<Buffer>((resolve) => {
      socket.on("data", (chunk) => {
        received = Buffer.concat([received, chunk as Buffer]);
        if (received.includes(first)) resolve(received);
      });
    });
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), domainTarget("example.com", 443)]));
    const bytes = await response;
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([5, 0]));
    expect(bytes.subarray(2, 12)).toEqual(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    expect(bytes.subarray(12)).toEqual(first);
    socket.destroy();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it("proxies checked public answers in mixed DNS results and keeps permitted local answers direct", async () => {
    const requested: string[] = [];
    const proxy = NodeNet.createServer((socket) => {
      let data = Buffer.alloc(0);
      let greeted = false;
      socket.on("data", (chunk) => {
        data = Buffer.concat([data, chunk as Buffer]);
        if (!greeted && data.length >= 3) {
          data = data.subarray(3);
          greeted = true;
          socket.write(Buffer.from([5, 0]));
        }
        if (greeted && data.length >= 10 && data[0] === 5 && data[1] === 1) {
          requested.push([...data.subarray(4, 8)].join("."));
          socket.write(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
          socket.removeAllListeners("data");
        }
      });
    });
    const local = NodeNet.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
    const proxyPort = (proxy.address() as NodeNet.AddressInfo).port;
    const localPort = (local.address() as NodeNet.AddressInfo).port;
    const opened = await openGate({
      decide: async () => null,
      resolve: async () => [{ address: "93.184.215.14", family: 4 }, { address: "127.0.0.1", family: 4 }],
      upstreamProxy: () => ({ host: "127.0.0.1", port: proxyPort }),
    });
    gates.push(opened);
    const { code, socket } = await connectThrough(opened.port, domainTarget("mixed.example", localPort));
    expect(code).toBe(0);
    expect(requested).toEqual(["93.184.215.14"]);
    const echoed = new Promise<Buffer>((resolve) => socket.once("data", resolve));
    socket.write("direct-local");
    expect((await echoed).toString()).toBe("direct-local");
    socket.destroy();
    await Promise.all([
      new Promise<void>((resolve) => proxy.close(() => resolve())),
      new Promise<void>((resolve) => local.close(() => resolve())),
    ]);
  });

  it("does not contact the configured upstream when the destination policy refuses", async () => {
    let proxyConnections = 0;
    const upstream = NodeNet.createServer(() => { proxyConnections++; });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const proxyPort = (upstream.address() as NodeNet.AddressInfo).port;
    const opened = await openGate({
      decide: async () => "local-network",
      resolve: async () => [{ address: "10.0.0.5", family: 4 }],
      upstreamProxy: () => ({ host: "127.0.0.1", port: proxyPort }),
    });
    gates.push(opened);
    const { code, socket } = await connectThrough(opened.port, domainTarget("private.example", 443));
    socket.destroy();
    expect(code).toBe(2);
    expect(proxyConnections).toBe(0);
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it("answers connection-refused when the allowed destination is not listening", async () => {
    const closed = NodeNet.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const closedPort = (closed.address() as NodeNet.AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const { port } = await gate({ ...serverRules, host: "desktop" });
    const { code, socket } = await connectThrough(port, ipv4Target("127.0.0.1", closedPort));
    socket.destroy();
    expect(code).toBe(5);
  });

  it("reaches the next address when the first family cannot route, as autoSelectFamily was meant to", async () => {
    // Answers only once the client speaks, so the answer never shares a packet with the gate's SOCKS reply.
    const reachable = NodeNet.createServer((socket) => socket.once("data", () => socket.end("reached")));
    await new Promise<void>((resolve) => reachable.listen(0, "127.0.0.1", resolve));
    const reachablePort = (reachable.address() as NodeNet.AddressInfo).port;
    // A mixed list is what a public name usually resolves to. The first address fails (nothing listens on ::1 at this
    // port, or the host has no IPv6 at all), with no network needed; the second is the local listener the gate must
    // reach anyway. The name is this machine's own, as in the test above, so the loopback answer is a place to
    // connect to, not a rebinding.
    const resolve = async () => [
      { address: "::1", family: 6 },
      { address: "127.0.0.1", family: 4 },
    ];
    const { port } = await gate({ ...serverRules, host: "desktop" }, [], resolve);
    const { code, socket } = await connectThrough(port, domainTarget("localhost", reachablePort));
    socket.write("hello");
    const answer = await new Promise<Buffer>((resolveAnswer, decline) => {
      socket.once("data", resolveAnswer);
      socket.once("close", () => decline(new Error("closed before an answer")));
      socket.once("error", decline);
    }).catch(() => Buffer.alloc(0));
    socket.destroy();
    await new Promise<void>((resolve) => reachable.close(() => resolve()));
    expect(code).toBe(0);
    expect(answer.toString()).toBe("reached");
  });

  it("fails instead of crashing when it cannot listen", async () => {
    const exhausted = Object.assign(new Error("too many open files"), { code: "EMFILE" });
    const listen = vi.spyOn(NodeNet.Server.prototype, "listen").mockImplementationOnce(function (this: NodeNet.Server) {
      process.nextTick(() => this.emit("error", exhausted));
      return this;
    });
    await expect(openGate({ decide: async () => null })).rejects.toBe(exhausted);
    listen.mockRestore();
  });

  it("closes every connection when it closes", async () => {
    const opened = await openGate({ decide: async () => null });
    const client = await new Promise<NodeNet.Socket>((resolve) => {
      // A client mid-handshake, which the gate must not wait on; closing resets it.
      const socket = NodeNet.connect(opened.port, "127.0.0.1", () => {
        socket.write(Buffer.from([5, 1, 0]));
        resolve(socket);
      });
      socket.on("error", () => {});
    });
    await opened.close();
    if (!client.closed) await new Promise<void>((resolve) => client.once("close", () => resolve()));
    expect(client.closed).toBe(true);
  });

  it("resolves localhost names as Chrome does, and literals as themselves", async () => {
    expect(await resolveTarget("localhost")).toEqual([{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
    expect(await resolveTarget("app.localhost.")).toEqual([{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
    expect(await resolveTarget("::ffff:7f00:1")).toEqual([{ address: "::ffff:7f00:1", family: 6 }]);
    expect(await resolveTarget("bad host name")).toEqual([]);
  });

  it("sends a whole Chrome through it, loopback and WebRTC included, and keeps it off the credential store", () => {
    expect(gateChromeFlags(4321, "darwin")).toEqual([
      "--proxy-server=socks5://127.0.0.1:4321",
      "--proxy-bypass-list=<-loopback>",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--use-mock-keychain",
    ]);
    expect(gateChromeFlags(4321, "linux").at(-1)).toBe("--password-store=basic");
    expect(gateChromeFlags(4321, "win32")).toHaveLength(4);
  });
});

describe("egress gate with the person's own computer as the way out", () => {
  type Opened = LinkOpened;
  /** An upstream that answers each open as `answer` says, and joins a stream to an echo of what it carries. */
  function upstream(answer: (target: GateTarget) => Opened | Promise<Opened>) {
    const asked: GateTarget[] = [];
    return { asked, upstream: { open: async (target: GateTarget) => { asked.push(target); return answer(target); } } };
  }
  const joinedEcho = (): Opened => ({
    join: (client: NodeNet.Socket, early: readonly Buffer[] = []) => {
      if (early.length) client.write(Buffer.concat([...early]));
      client.on("data", (chunk: Buffer) => client.write(chunk));
    },
    cancel: () => {},
  });
  async function gateThrough(way: ReturnType<typeof upstream>["upstream"] | null, resolve?: (host: string) => Promise<Array<{ address: string; family: number }>>) {
    const refusals: Array<[GateTarget, string]> = [];
    const opened = await openGate({
      refuseName: (target) => (target.host.endsWith("reddit.com") ? "reddit" : null),
      decide: (target, addresses) => refusalFor(target, addresses, { host: "cloud", ownPort: (port) => port === 8799, botPort: async () => false, localNetwork: false, allowed: () => false }, ownAddresses(interfaces())),
      onRefusal: (target, reason) => refusals.push([target, reason]),
      upstream: () => way,
      own: () => ownAddresses(interfaces()),
      ...(resolve ? { resolve } : {}),
    });
    gates.push(opened);
    return { port: opened.port, refusals };
  }

  it("sends a public name and a public address through it, unresolved here, bytes early and late included", async () => {
    const looked: string[] = [];
    const way = upstream(joinedEcho);
    const { port } = await gateThrough(way.upstream, async (host) => { looked.push(host); return []; });
    const echoed = await new Promise<string>((resolve) => {
      const socket = NodeNet.connect(port, "127.0.0.1", () => {
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), domainTarget("www.instagram.com", 443), Buffer.from("early")]));
      });
      let received = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        if (received.length === 12 + 5) socket.write("+late");
        if (received.length >= 12 + 10) { socket.destroy(); resolve(received.subarray(12).toString()); }
      });
    });
    expect(echoed).toBe("early+late");
    const { code, socket } = await connectThrough(port, ipv4Target("93.184.215.14", 443));
    socket.destroy();
    expect(code).toBe(0);
    expect(way.asked).toEqual([{ host: "www.instagram.com", port: 443 }, { host: "93.184.215.14", port: 443 }]);
    expect(looked, "the person's computer looks the name up, not My Cloud").toEqual([]);
  });

  it("keeps this machine's names and every non-public address on its own way, under its own policy", async () => {
    const way = upstream(joinedEcho);
    const { port, refusals } = await gateThrough(way.upstream);
    for (const target of [domainTarget("localhost", 8799), ipv4Target("127.0.0.1", 8799), ipv4Target("10.0.0.1", 80), ipv4Target("169.254.169.254", 80), ipv6Target("fdaa::3", 4280), ipv6Target("64:ff9b::a00:1", 80), ipv4Target(OWN_PUBLIC_IPV4, 443)]) {
      const { code, socket } = await connectThrough(port, target);
      socket.destroy();
      expect(code).toBe(2);
    }
    expect(way.asked, "nothing private is ever asked of the person's computer").toEqual([]);
    expect(refusals.map(([, reason]) => reason)).toEqual(["omb", "omb", "local-network", "metadata", "local-network", "local-network", "this-computer"]);
  });

  it("refuses Reddit before anything else, and never asks the person's computer for it", async () => {
    const way = upstream(joinedEcho);
    const { port, refusals } = await gateThrough(way.upstream);
    const { code, socket } = await connectThrough(port, domainTarget("old.reddit.com", 443));
    socket.destroy();
    expect(code).toBe(2);
    expect(way.asked).toEqual([]);
    expect(refusals).toEqual([[{ host: "old.reddit.com", port: 443 }, "reddit"]]);
  });

  it("reports the computer's refusal as the page's, and answers its failures as SOCKS does", async () => {
    const way = upstream((target) => (target.host === "router.test" ? { refused: "home-network" } : target.port === 8080 ? { refused: "port" } : { failed: target.host === "closed.test" ? "refused" : "unreachable" }));
    const { port, refusals } = await gateThrough(way.upstream);
    const codes: number[] = [];
    for (const target of [domainTarget("router.test", 443), domainTarget("example.test", 8080), domainTarget("closed.test", 443), domainTarget("down.test", 443)]) {
      const { code, socket } = await connectThrough(port, target);
      socket.destroy();
      codes.push(code);
    }
    expect(codes).toEqual([2, 2, 5, 4]);
    expect(refusals.map(([target, reason]) => [target.host, reason])).toEqual([["router.test", "home-network"], ["example.test", "port"]]);
  });

  it("goes its own way when the computer is gone before it answers, and the moment none is offered", async () => {
    const resolved: string[] = [];
    const resolve = async (host: string) => { resolved.push(host); return []; };
    const gone = await gateThrough(upstream(() => ({ gone: true })).upstream, resolve);
    const first = await connectThrough(gone.port, domainTarget("example.test", 443));
    first.socket.destroy();
    expect(first.code, "answered at once, from this server's own way (the name does not resolve here)").toBe(4);
    const none = await gateThrough(null, resolve);
    const second = await connectThrough(none.port, domainTarget("example.test", 443));
    second.socket.destroy();
    expect(second.code).toBe(4);
    expect(resolved).toEqual(["example.test", "example.test"]);
  });

  it("cancels a stream whose browser connection left while the computer was connecting it", async () => {
    let answer: (opened: Opened) => void = () => {};
    const cancelled = vi.fn();
    const way = upstream(() => new Promise<Opened>((resolve) => { answer = resolve; }));
    const { port } = await gateThrough(way.upstream);
    const socket = NodeNet.connect(port, "127.0.0.1", () => socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), domainTarget("example.test", 443)])));
    socket.on("error", () => {});
    await vi.waitFor(() => expect(way.asked).toHaveLength(1));
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer({ join: () => { throw new Error("joined a connection that left"); }, cancel: cancelled });
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
  });
});

describe("the order addresses are tried in", () => {
  it("lets the families take turns, the first listed family first, and keeps every address", () => {
    const six = (n: number) => ({ address: `2001:db8::${n}`, family: 6 }), four = (n: number) => ({ address: `203.0.113.${n}`, family: 4 });
    expect(familiesInTurn([six(1), six(2), six(3), four(1), four(2)])).toEqual([six(1), four(1), six(2), four(2), six(3)]);
    expect(familiesInTurn([four(1), four(2)])).toEqual([four(1), four(2)]);
    expect(familiesInTurn([])).toEqual([]);
  });
});

describe("an earlier port", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const refusing = (code: string) => function (this: NodeNet.Server) {
    process.nextTick(() => this.emit("error", Object.assign(new Error(`listen ${code}`), { code })));
    return this;
  };

  it.each(["EADDRINUSE", "EACCES"])("gives way to any free one when the system answers %s", async (code) => {
    const listen = vi.spyOn(NodeNet.Server.prototype, "listen").mockImplementationOnce(refusing(code));
    const opened = await openGate({ decide: async () => null, port: 60406 });
    gates.push(opened);
    expect(listen.mock.calls).toEqual([[60406, "127.0.0.1"], [0, "127.0.0.1"]]);
    expect(opened.port).toBeGreaterThan(0);
  });

  it("still fails when the system refuses any port at all", async () => {
    const listen = vi.spyOn(NodeNet.Server.prototype, "listen").mockImplementation(refusing("EACCES"));
    await expect(openGate({ decide: async () => null, port: 60406 })).rejects.toMatchObject({ code: "EACCES" });
    expect(listen).toHaveBeenCalledTimes(2);
  });
});
