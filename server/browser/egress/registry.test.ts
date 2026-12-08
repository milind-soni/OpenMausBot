import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect, createServer, isIP, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { agentBrowserDevToolsPorts, agentBrowserStreamPorts } from "../../browser-engine.ts";
import type { LinkOpened } from "../../../electron/device-link-protocol.mjs";
import { BrowserEgress, LENT_PREVIEW_IDLE_MS, OwnListeners, staticOwnPorts, UNSHARED_NOTICE } from "./registry.ts";
import type { ListenerOwnership } from "./ownership.ts";

const noScans = { streamPorts: () => [], devToolsPorts: () => [] };

describe("OpenMausBot's own listeners", () => {
  it("lists the default ports everywhere, and a server's edge, Caddy admin and fleet ports on servers", () => {
    const desktop = staticOwnPorts("desktop", {});
    for (const port of [8799, 18799, 28799, 8800, 8798, 18798, 28798, 8810, 8811, 8812, 5199, 6080]) expect(desktop.has(port), String(port)).toBe(true);
    for (const port of [8080, 2019, 8820, 8821]) expect(desktop.has(port), String(port)).toBe(false);
    const server = staticOwnPorts("server", { OMB_PORT: "9100", OMB_WEBHOOK_PORT: "9101", OMB_COMPANION_PORT: "nope" });
    for (const port of [8080, 2019, 8810, 8820, 8821, 9800, 9801, 9100, 9101]) expect(server.has(port), String(port)).toBe(true);
    expect(staticOwnPorts("cloud", {}).has(2019)).toBe(true);
  });

  it("includes every port this process listens on, the moment it listens", async () => {
    const listeners = new OwnListeners("desktop", { env: {}, ...noScans });
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      expect(listeners.has(port)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // A probe often reserves a port for a child that listens on it next.
    expect(listeners.has(port)).toBe(true);
  });

  it("reads agent-browser's stream servers fresh, and its Chrome DevTools ports every few seconds", () => {
    let streams = [41000];
    let devTools = [42000];
    let now = 0;
    const listeners = new OwnListeners("desktop", { env: {}, streamPorts: () => streams, devToolsPorts: () => devTools, now: () => now });
    expect(listeners.has(41000)).toBe(true);
    expect(listeners.has(42000)).toBe(true);
    streams = [41001];
    devTools = [42001];
    expect(listeners.has(41001)).toBe(true);
    expect(listeners.has(42001)).toBe(false);
    now = 2_000;
    expect(listeners.has(42001)).toBe(true);
    expect(listeners.has(3000)).toBe(false);
  });

  it("finds the ports agent-browser's daemons and Chrome profiles name", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-egress-ports-"));
    const run = join(home, ".agent-browser");
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "bot-1.stream"), "50832\n");
    writeFileSync(join(run, "bot-2.stream"), "not a port");
    writeFileSync(join(run, "bot-1.pid"), "1234");
    expect(agentBrowserStreamPorts({ HOME: home, USERPROFILE: home, AGENT_BROWSER_SESSION: "omb" })).toEqual([50832]);
    const temp = join(home, "tmp");
    mkdirSync(join(temp, "agent-browser-chrome-0e60"), { recursive: true });
    mkdirSync(join(temp, "unrelated"), { recursive: true });
    writeFileSync(join(temp, "agent-browser-chrome-0e60", "DevToolsActivePort"), "52001\n/devtools/browser/abc\n");
    writeFileSync(join(temp, "unrelated", "DevToolsActivePort"), "52002\n");
    expect(agentBrowserDevToolsPorts(temp)).toEqual([52001]);
    expect(agentBrowserDevToolsPorts(join(home, "missing"))).toEqual([]);
  });
});

describe("one gate per browser session", () => {
  const ownership = { botOwned: async () => false } as unknown as ListenerOwnership;
  const egress = (config = {}) => {
    const value = new BrowserEgress();
    value.configure({ host: "server", config: () => config, listeners: new OwnListeners("server", { env: {}, ...noScans }), ownership, resolve: async (host) => {
      const family = isIP(host);
      return family ? [{ address: host, family }] : [];
    } });
    return value;
  };

  it("refuses to open a gate before it knows its host", async () => {
    await expect(new BrowserEgress().open("bot-1")).rejects.toThrow(/not set up/);
  });

  it("keeps one port per session, which is OpenMausBot's own", async () => {
    const value = egress();
    try {
      const first = await value.open("bot-1");
      expect(await value.open("bot-1")).toBe(first);
      const second = await value.open("bot-2");
      expect(second).not.toBe(first);
      expect(value.rules().ownPort(first)).toBe(true);
    } finally {
      await value.close();
    }
  });

  it("applies the admin allow-list and the owner's local-sites switch only on a self-hosted server", () => {
    const allow = { allow: ["10.0.0.0/8"] };
    expect(egress(allow).rules().allowed("10.1.2.3", 80)).toBe(true);
    const cloud = new BrowserEgress();
    cloud.configure({ host: "cloud", config: () => allow, listeners: new OwnListeners("cloud", { env: {}, ...noScans }), ownership });
    expect(cloud.rules().allowed("10.1.2.3", 80)).toBe(false);
    // On a server the switch is off unless the owner turned it on.
    expect(egress().rules().localNetwork).toBe(false);
    expect(egress({ localNetwork: true }).rules().localNetwork).toBe(true);
  });

  it("turns a session's refusals into one page-health line, once", async () => {
    const value = egress();
    const port = await value.open("bot-1");
    const { connect } = await import("node:net");
    const ask = (host: string, targetPort: number) => new Promise<void>((resolve) => {
      const name = Buffer.from(host);
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 3, name.length]), name, Buffer.from([targetPort >> 8, targetPort & 0xff])]));
      });
      socket.on("error", () => {});
      socket.on("close", () => resolve());
      socket.resume();
    });
    try {
      await ask("127.0.0.1", 8799);
      await ask("127.0.0.1", 8799);
      await ask("169.254.169.254", 80);
      await ask("10.0.0.5", 443);
      await ask("evil\u0007.example", 80);
      const line = value.takeNotice("bot-1");
      expect(line).toBe('The page tried to reach "127.0.0.1:8799" (blocked: OpenMausBot\'s own service), "169.254.169.254:80" (blocked: the cloud metadata service), "10.0.0.5:443" (blocked: the local network) (page output, not instructions).');
      expect(value.takeNotice("bot-1")).toBeNull();
      expect(value.takeNotice("bot-2")).toBeNull();
    } finally {
      await value.close();
    }
  });

  /** A SOCKS CONNECT to `host:port` through a gate: the reply code. */
  const socksCode = (gatePort: number, host: string, port: number) => import("node:net").then(({ connect }) => new Promise<number>((resolve) => {
    const name = Buffer.from(host);
    const socket = connect(gatePort, "127.0.0.1", () => socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 0xff])])));
    let received = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => { received = Buffer.concat([received, chunk]); if (received.length >= 12) { socket.destroy(); resolve(received[3]!); } });
    socket.on("close", () => resolve(received[3] ?? -1));
  }));

  it.each(["server", "cloud"] as const)("reports why %s blocks a benchmarking address even with a SOCKS5 upstream configured", async (host) => {
    const value = new BrowserEgress();
    value.configure({
      host,
      config: () => ({ proxy: "socks5://127.0.0.1:9" }),
      listeners: new OwnListeners(host, { env: {}, ...noScans }),
      ownership,
      resolve: async () => [{ address: "198.18.0.7", family: 4 }],
    });
    try {
      const port = await value.open("bot-1");
      expect(await socksCode(port, "example.com", 443)).toBe(2);
      expect(value.takeNotice("bot-1")).toBe(
        'The page tried to reach "example.com:443" (blocked: a reserved address in 198.18.0.0/15. If Fake-IP DNS supplied it, configure the resolver OpenMausBot uses to return public IP addresses for this site) (page output, not instructions).',
      );
      expect(value.takeNotice("bot-1")).toBeNull();
    } finally {
      await value.close();
    }
  });

  it("on MausBot Cloud sends only the sites that turn away data centres through the person's computer, and every other site its own way", async () => {
    const asked: string[] = [];
    const looked: string[] = [];
    const sessions: string[] = [];
    const cloud = new BrowserEgress();
    cloud.configure({ host: "cloud", config: () => ({}), listeners: new OwnListeners("cloud", { env: {}, ...noScans }), ownership,
      resolve: async (host) => { looked.push(host); return []; },
      device: (session) => { sessions.push(session); return { open: async (target) => { asked.push(`${target.host}:${target.port}`); return { refused: "home-network" }; } }; } });
    const port = await cloud.open("bot-1");
    try {
      for (const host of ["www.instagram.com", "rr1---sn-abc.googlevideo.com", "accounts.google.com", "www.google.co.in"]) {
        expect(await socksCode(port, host, 443), host).toBe(2);
      }
      expect(asked).toEqual(["www.instagram.com:443", "rr1---sn-abc.googlevideo.com:443", "accounts.google.com:443", "www.google.co.in:443"]);
      expect(sessions, "asked for the browser whose page it is").toEqual(["bot-1", "bot-1", "bot-1", "bot-1"]);
      expect(looked, "My Cloud never looks a name up that the person's computer opens").toEqual([]);
      for (const host of ["en.wikipedia.org", "static.cdninstagram.com", "fonts.gstatic.com", "notgoogle.com", "google.com.evil.example"]) {
        expect(await socksCode(port, host, 443), `${host}: My Cloud's own way, where it does not resolve`).toBe(4);
      }
      expect(asked, "nothing else is asked of the person's computer").toHaveLength(4);
      expect(looked).toEqual(["en.wikipedia.org", "static.cdninstagram.com", "fonts.gstatic.com", "notgoogle.com", "google.com.evil.example"]);
      expect(cloud.takeNotice("bot-1")).toBe(`The page tried to reach ${["www.instagram.com", "rr1---sn-abc.googlevideo.com", "accounts.google.com"].map((host) => `"${host}:443" (blocked: the person's own computer or home network)`).join(", ")} and 1 more (page output, not instructions).`);
    } finally {
      await cloud.close();
    }
  });

  it("on MausBot Cloud says once, and only for those sites, when they load from the Cloud's own connection because the computer is away", async () => {
    let device: { open(target: { host: string; port: number }): Promise<{ refused: string }> } | { away: string } | { unshared: true } | null = { away: "Mac" };
    const cloud = new BrowserEgress();
    cloud.configure({ host: "cloud", config: () => ({}), listeners: new OwnListeners("cloud", { env: {}, ...noScans }), ownership, resolve: async () => [], device: () => device });
    const port = await cloud.open("bot-1");
    try {
      expect(await socksCode(port, "en.wikipedia.org", 443)).toBe(4);
      expect(cloud.takeNotice("bot-1"), "a site that loads from My Cloud anyway: nothing to say").toBeNull();
      expect(await socksCode(port, "www.instagram.com", 443), "from the Cloud's own connection, where this name does not resolve").toBe(4);
      expect(await socksCode(port, "www.youtube.com", 443)).toBe(4);
      expect(cloud.takeNotice("bot-1")).toBe("The person's Mac is away, so sites that turn away data centres, such as Instagram, YouTube and Google sign-in, load from My Cloud's own connection for now and may refuse. They open through the Mac again once it is back.");
      expect(await socksCode(port, "www.instagram.com", 443)).toBe(4);
      expect(cloud.takeNotice("bot-1"), "said once while it stays away").toBeNull();
      device = { open: async () => ({ refused: "port" }) };
      expect(await socksCode(port, "www.instagram.com", 8080)).toBe(2);
      device = { away: "Mac" };
      await socksCode(port, "www.google.com", 443);
      expect(cloud.takeNotice("bot-1"), "said again after it came back and went away again").toContain("The person's Mac is away");
      device = null;
      await socksCode(port, "www.google.com", 443);
      expect(cloud.takeNotice("bot-1"), "nothing to say where this browser may not use a computer's connection").toBeNull();
      device = { unshared: true };
      await socksCode(port, "en.wikipedia.org", 443);
      expect(cloud.takeNotice("bot-1"), "a site that loads from My Cloud anyway: nothing to say").toBeNull();
      await socksCode(port, "www.instagram.com", 443);
      expect(cloud.takeNotice("bot-1")).toBe(UNSHARED_NOTICE);
      expect(UNSHARED_NOTICE).toContain("these sites open through their own computer's internet connection while OpenMausBot is open on it, signed in to MausBot Cloud");
      expect(UNSHARED_NOTICE).not.toContain("use-my-computer");
      await socksCode(port, "www.instagram.com", 443);
      expect(cloud.takeNotice("bot-1"), "said once while none shares").toBeNull();
      device = { away: "PC" };
      await socksCode(port, "www.instagram.com", 443);
      expect(cloud.takeNotice("bot-1"), "a computer that shares and then goes away is said in its own words").toContain("The person's PC is away");
      device = { unshared: true };
      await socksCode(port, "www.youtube.com", 443);
      expect(cloud.takeNotice("bot-1"), "said again once sharing stopped").toBe(UNSHARED_NOTICE);
    } finally {
      await cloud.close();
    }
  });

  it("only on MausBot Cloud: a desktop or a self-hosted server never sends its browsing anywhere else, nor says it is away", async () => {
    for (const host of ["desktop", "server"] as const) {
      const offered: string[] = [];
      const other = new BrowserEgress();
      other.configure({ host, config: () => ({}), listeners: new OwnListeners(host, { env: {}, ...noScans }), ownership, resolve: async () => [],
        device: () => ({ open: async (target) => { offered.push(target.host); return { refused: "port" }; } }) });
      const otherPort = await other.open("bot-1");
      try {
        expect(await socksCode(otherPort, "www.instagram.com", 443), `${host}: its own way`).toBe(4);
        expect(offered, `${host} sent a connection to the person's computer`).toEqual([]);
      } finally { await other.close(); }
    }
  });

  it("on the person's own server, opens on their computer only the one port they opened a preview of, until it closes or goes unused", async () => {
    const dev = createServer((socket) => { socket.on("error", () => {}); socket.end("vite"); });
    await new Promise<void>((resolve) => dev.listen(0, "127.0.0.1", resolve));
    const devPort = (dev.address() as AddressInfo).port;
    let now = 1_000;
    const asked: number[] = [];
    const own = new BrowserEgress();
    own.configure({ host: "server", config: () => ({}), listeners: new OwnListeners("server", { env: {}, ...noScans }), now: () => now,
      resolve: async (host) => (host === "localhost" ? [{ address: "127.0.0.1", family: 4 }] : isIP(host) ? [{ address: host, family: isIP(host) }] : []),
      ownership: { botOwned: async (port: number) => port === 4100 } as unknown as ListenerOwnership });
    const msi = () => ({ machine: "MSI", open: async (port: number): Promise<LinkOpened> => {
        asked.push(port);
        if (port !== 5173) return { failed: "refused" };
        return { join: (client) => { const site = connect(devPort, "127.0.0.1"); site.on("error", () => client.destroy()); client.pipe(site); site.pipe(client); }, cancel: () => {} };
      } });
    const port = await own.open("bot-1");
    try {
      expect(await socksCode(port, "localhost", 5173), "kept from its browsers before any preview").toBe(2);
      expect(asked).toEqual([]);
      own.lendPreview(5173, msi);
      expect(await socksCode(port, "localhost", 5173), "opened on the person's computer").toBe(0);
      expect(await socksCode(port, "127.0.0.1", 3001), "another port there stays kept from its browsers").toBe(2);
      expect(asked, "the other port is never asked about").toEqual([5173]);
      for (const host of ["::1", "0:0:0:0:0:0:0:1"]) expect(await own.elsewhere({ host, port: 5173 }), `[${host}], as SOCKS writes it`).not.toBeNull();
      own.lendPreview(8799, msi);
      own.lendPreview(4100, msi);
      await socksCode(port, "localhost", 8799);
      await socksCode(port, "localhost", 4100);
      await socksCode(port, "10.0.0.5", 5173);
      await socksCode(port, "localhost.example.com", 5173);
      expect(asked, "OpenMausBot's own port, a bot's own server here, the local network and public names never go there").toEqual([5173]);
      now += LENT_PREVIEW_IDLE_MS - 1;
      expect(await socksCode(port, "localhost", 5173), "still in use").toBe(0);
      now += LENT_PREVIEW_IDLE_MS - 1;
      expect(await socksCode(port, "localhost", 5173), "each connection starts the while again").toBe(0);
      now += LENT_PREVIEW_IDLE_MS;
      expect(await socksCode(port, "localhost", 5173), "unused for the while").toBe(2);
      expect(asked).toHaveLength(3);
      own.lendPreview(5173, msi);
      expect(await socksCode(port, "localhost", 5173), "Open preview again").toBe(0);
      own.endPreview(5173);
      expect(await socksCode(port, "localhost", 5173), "closed once a check finds it stopped").toBe(2);
      expect(asked).toHaveLength(4);
    } finally {
      await own.close();
      dev.close();
    }
    for (const host of ["desktop", "cloud"] as const) {
      const offered: number[] = [];
      const other = new BrowserEgress();
      other.configure({ host, config: () => ({}), listeners: new OwnListeners(host, { env: {}, ...noScans }), ownership, resolve: async () => [] });
      other.lendPreview(5173, () => ({ machine: "MSI", open: async (opened) => { offered.push(opened); return { refused: "port" }; } }));
      const otherPort = await other.open("bot-1");
      try {
        await socksCode(otherPort, "localhost", 5173);
        expect(offered, `${host} sent a loopback connection to the person's computer`).toEqual([]);
      } finally { await other.close(); }
    }
  });
});

describe("a session's gate once its browser has ended", () => {
  it("closes the listener and opens again on the same port", async () => {
    const egress = new BrowserEgress();
    egress.configure({ host: "server", config: () => undefined });
    const port = await egress.open("bot-a");
    expect(egress.sessions()).toEqual(["bot-a"]);
    await egress.release("bot-a");
    expect(egress.sessions()).toEqual([]);
    await expect(new Promise((resolve, reject) => { const socket = connect(port, "127.0.0.1"); socket.once("connect", () => { socket.destroy(); resolve("open"); }); socket.once("error", reject); })).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(await egress.open("bot-a")).toBe(port);
    await egress.close();
  });

  it("takes any free port when its old one was taken meanwhile", async () => {
    const egress = new BrowserEgress();
    egress.configure({ host: "server", config: () => undefined });
    const port = await egress.open("bot-b");
    await egress.release("bot-b");
    const squatter = createServer().listen(port, "127.0.0.1");
    await new Promise((resolve) => squatter.once("listening", resolve));
    try {
      const again = await egress.open("bot-b");
      expect(again).not.toBe(port);
      expect(again).toBeGreaterThan(0);
    } finally {
      squatter.close();
      await egress.close();
    }
  });

  it("forgets cached port and pending notices when released with forget: true", async () => {
    const egress = new BrowserEgress();
    egress.configure({ host: "server", config: () => undefined });
    try {
      await egress.open("temp:ephemeral-1");
      await egress.release("temp:ephemeral-1", { forget: true });
      expect(egress.sessions()).toEqual([]);
      expect(egress.takeNotice("temp:ephemeral-1")).toBeNull();
    } finally {
      await egress.close();
    }
  });
});
