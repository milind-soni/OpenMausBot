import { createServer, request, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { createTailnetShare, hostAllowed, readTailnetShare, tailnetPeerAllowed, tailnetShareFromEnv } from "./tailnet-listener.ts";
import { createUpgrades } from "./routes/upgrades.ts";
import { freePortBlock } from "./testing/ports.ts";

const NAME = "macmini.tail1234.ts.net";

describe("a tailnet share's configuration", () => {
  it("takes a MagicDNS name with an HTTPS origin on that name, or addresses to listen on", () => {
    expect(readTailnetShare({ name: "MacMini.tail1234.ts.net.", served: "https://macmini.tail1234.ts.net" })).toEqual({ name: NAME, served: "https://macmini.tail1234.ts.net" });
    expect(readTailnetShare({ name: NAME, addresses: ["100.101.102.103", "::ffff:100.101.102.103", "fd7a:115c:a1e0::1"] }))
      .toEqual({ name: NAME, addresses: ["100.101.102.103", "fd7a:115c:a1e0::1"] });
    expect(readTailnetShare({ name: NAME })).toEqual({ name: NAME, addresses: "interface" });
    expect(readTailnetShare({ name: NAME, served: `https://${NAME}:8443`, addresses: "interface" })).toEqual({ name: NAME, served: `https://${NAME}:8443`, addresses: "interface" });
    expect(readTailnetShare({ name: NAME, served: `https://${NAME}`, addresses: "interface" })).toEqual({ name: NAME, served: `https://${NAME}` });
    expect(readTailnetShare({ name: NAME, served: `https://${NAME}:8443`, addresses: ["100.101.102.103"] })).toEqual({ name: NAME, served: `https://${NAME}:8443` });
  });

  it("fails closed on anything else: other names, other origins, wildcard or loopback addresses", () => {
    for (const input of [
      null, "x", { name: "macmini.example.com" }, { name: NAME, served: "https://evil.example.com" }, { name: NAME, served: "http://macmini.tail1234.ts.net" },
      { name: NAME, served: "https://macmini.tail1234.ts.net/pair" }, { name: NAME, addresses: ["0.0.0.0"] }, { name: NAME, addresses: ["::"] },
      { name: NAME, addresses: ["127.0.0.1"] }, { name: NAME, addresses: ["macmini.local"] }, { name: NAME, addresses: [] },
      { name: NAME, addresses: ["::0"] }, { name: NAME, addresses: ["0::"] }, { name: NAME, addresses: ["0:0::0"] }, { name: NAME, addresses: ["192.168.1.20"] }, { name: NAME, addresses: ["fd00::1"] },
    ]) expect(readTailnetShare(input), JSON.stringify(input)).toBeNull();
  });

  it("accepts a Headscale / custom MagicDNS suffix only when explicitly opted in", () => {
    expect(readTailnetShare({ name: "mini.example.internal" })).toBeNull();
    expect(readTailnetShare({ name: "mini.example.internal" }, undefined, { allowCustomDomain: true }))
      .toEqual({ name: "mini.example.internal", addresses: "interface", customDomain: true });
    expect(tailnetShareFromEnv({ OMB_TAILNET_NAME: "mini.example.internal" })).toBeNull();
    expect(tailnetShareFromEnv({ OMB_TAILNET_NAME: "mini.example.internal", OMB_TAILNET_CUSTOM_DOMAIN: "1" }))
      .toEqual({ name: "mini.example.internal", addresses: "interface", customDomain: true });
  });

  it("takes a test rig's stand-in address only when named exactly", () => {
    expect(readTailnetShare({ name: NAME, addresses: ["192.168.1.20"] }, "192.168.1.20")).toEqual({ name: NAME, addresses: ["192.168.1.20"] });
    expect(readTailnetShare({ name: NAME, addresses: ["192.168.1.21"] }, "192.168.1.20")).toBeNull();
  });

  it("reads the environment openmausbot serve --tailscale sets", () => {
    expect(tailnetShareFromEnv({})).toBeNull();
    expect(tailnetShareFromEnv({ OMB_TAILNET_NAME: NAME, OMB_TAILNET_ADDRESSES: "100.101.102.103, fd7a:115c:a1e0::1" }))
      .toEqual({ name: NAME, addresses: ["100.101.102.103", "fd7a:115c:a1e0::1"] });
    expect(tailnetShareFromEnv({ OMB_TAILNET_NAME: NAME })).toEqual({ name: NAME, addresses: "interface" });
    expect(tailnetShareFromEnv({ OMB_TAILNET_NAME: NAME, OMB_TAILNET_SERVED: `https://${NAME}` })).toEqual({ name: NAME, served: `https://${NAME}` });
  });

  it("keeps listening on the tailnet when openmausbot serve --tailscale lands on 8443 because 443 is taken", () => {
    expect(tailnetShareFromEnv({ OMB_TAILNET_NAME: NAME, OMB_TAILNET_SERVED: `https://${NAME}:8443` }))
      .toEqual({ name: NAME, served: `https://${NAME}:8443`, addresses: "interface" });
    expect(tailnetShareFromEnv({ OMB_TAILNET_NAME: NAME, OMB_TAILNET_SERVED: `https://${NAME}:443` })).toEqual({ name: NAME, served: `https://${NAME}` });
  });
});

describe("who a tailnet listener answers", () => {
  it("answers Tailscale peers and this machine, never a LAN or public peer", () => {
    const bound = ["100.101.102.103"];
    expect(tailnetPeerAllowed("100.64.12.34", bound)).toBe(true);
    expect(tailnetPeerAllowed("::ffff:100.64.12.34", bound)).toBe(true);
    expect(tailnetPeerAllowed("fd7a:115c:a1e0::9", bound)).toBe(true);
    expect(tailnetPeerAllowed("100.101.102.103", bound)).toBe(true);
    for (const peer of ["192.168.1.50", "10.0.0.2", "203.0.113.9", "127.0.0.1", "fd00::1", undefined]) expect(tailnetPeerAllowed(peer, bound)).toBe(false);
  });

  it("matches the Host header exactly, ignoring case only", () => {
    const allowed = new Set([`${NAME}:8799`, "100.101.102.103:8799"]);
    expect(hostAllowed(`MacMini.tail1234.ts.net:8799`, allowed)).toBe(true);
    for (const host of [NAME, `${NAME}:8800`, `evil.${NAME}:8799`, "127.0.0.1:8799", "localhost:8799", undefined, ""]) expect(hostAllowed(host, allowed)).toBe(false);
  });
});

function ask(port: number, host: string, path = "/"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const call = request({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    call.on("error", reject);
    call.end();
  });
}

describe("the listeners", () => {
  let share: ReturnType<typeof createTailnetShare> | null = null;
  afterEach(async () => { await share?.close(); share = null; });

  it("waits for the main listener, then hands only requests naming the share to the server's handler", async () => {
    const port = await freePortBlock([0]);
    const attached: Server[] = [];
    share = createTailnetShare({ port: () => port, handle: async (_req, res) => { res.end("handled"); }, attach: (server) => attached.push(server) });
    await share.apply({ name: NAME, addresses: ["127.0.0.1"] });
    expect(share.origin()).toBeNull();
    await share.start();
    expect(attached).toHaveLength(1);
    expect(share.origin()).toBe(`http://${NAME}:${port}`);
    expect(share.state()).toEqual({ origin: `http://${NAME}:${port}`, listening: ["127.0.0.1"], error: null });
    expect(await ask(port, `${NAME}:${port}`)).toEqual({ status: 200, body: "handled" });
    expect((await ask(port, `127.0.0.1:${port}`)).status).toBe(200);
    const refused = await ask(port, `evil.example.com:${port}`);
    expect(refused.status).toBe(421);
    expect(refused.body).not.toContain("handled");

    await share.apply(null);
    expect(share.origin()).toBeNull();
    await expect(ask(port, `${NAME}:${port}`)).rejects.toThrow();
  });

  it("ends an open WebSocket when the share closes, and the next change isn't held up by it", async () => {
    const port = await freePortBlock([0]);
    const upgrades = createUpgrades();
    upgrades.route(() => true);
    const accepted: Socket[] = [];
    share = createTailnetShare({ port: () => port, attach: (server, handle) => upgrades.attach(server, handle), handle: async (req) => {
      const upgrade = upgrades.pending(req)!;
      upgrade.release();
      upgrade.socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      accepted.push(upgrade.socket);
    } });
    await share.start();
    await share.apply({ name: NAME, addresses: ["127.0.0.1"] });
    const open = () => new Promise<{ client: Socket; line: string }>((resolve, reject) => {
      const client = connect(port, "127.0.0.1", () => client.write(`GET /socket HTTP/1.1\r\nHost: ${NAME}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`));
      client.once("data", (data) => resolve({ client, line: String(data).split("\r\n")[0]! }));
      client.once("error", reject);
    });
    const held = await open();
    expect(held.line).toContain("101");
    const ended = new Promise<void>((resolve) => held.client.once("close", () => resolve()));

    await share.apply(null);
    await ended;
    expect(accepted[0]!.destroyed).toBe(true);

    await share.apply({ name: NAME, addresses: ["127.0.0.1"] });
    expect(share.state().listening).toEqual(["127.0.0.1"]);
    const again = await open();
    expect(again.line).toContain("101");
    again.client.destroy();
  });

  it("logs a bind failure once while it lasts, and again when it changes or comes back after a recovery", async () => {
    const port = await freePortBlock([0]);
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(port, "127.0.0.1", resolve));
    const lines: string[] = [];
    share = createTailnetShare({ port: () => port, handle: async () => {}, attach: () => {}, interfaces: () => ({}), log: (line) => lines.push(line) });
    await share.start();
    const failures = () => lines.filter((line) => line.startsWith("tailnet: could not") || line.includes("has no address"));
    try {
      for (let tries = 0; tries < 4; tries++) await share.apply({ name: NAME, addresses: ["127.0.0.1"] });
      expect(failures()).toHaveLength(1);
      expect(failures()[0]).toContain("127.0.0.1: EADDRINUSE");
      for (let tries = 0; tries < 3; tries++) await share.apply({ name: NAME, addresses: "interface" });
      expect(failures()).toHaveLength(2);
      expect(failures()[1]).toContain("has no address");
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
    await share.apply({ name: NAME, addresses: ["127.0.0.1"] });
    expect(share.state()).toMatchObject({ listening: ["127.0.0.1"], error: null });
    for (let tries = 0; tries < 3; tries++) await share.apply({ name: NAME, addresses: "interface" });
    expect(failures()).toHaveLength(3);
  });

  it("says why nothing listens, and links to the served HTTPS origin without binding", async () => {
    const port = await freePortBlock([0]);
    share = createTailnetShare({ port: () => port, handle: async () => {}, attach: () => {}, interfaces: () => ({ en0: [{ address: "192.168.1.20", family: "IPv4", internal: false, netmask: "", mac: "", cidr: null }] }) });
    await share.start();
    await share.apply({ name: NAME, addresses: "interface" });
    expect(share.state()).toEqual({ origin: null, listening: [], error: "Tailscale's interface has no address on this computer" });
    await share.apply({ name: NAME, served: `https://${NAME}` });
    expect(share.state()).toEqual({ origin: `https://${NAME}`, listening: [], error: null });
  });

  it("a share served on another port than 443 also listens on the tailnet; one on 443 binds nothing", async () => {
    const port = await freePortBlock([0]);
    share = createTailnetShare({ port: () => port, handle: async (_req, res) => { res.end("handled"); }, attach: () => {} });
    await share.start();
    const served = `https://${NAME}:8443`;
    await share.apply({ name: NAME, served, addresses: ["127.0.0.1"] });
    expect(share.state()).toEqual({ origin: served, listening: ["127.0.0.1"], error: null });
    expect(await ask(port, `${NAME}:${port}`)).toEqual({ status: 200, body: "handled" });
    await share.apply(readTailnetShare({ name: NAME, served: `https://${NAME}`, addresses: "interface" }));
    expect(share.state()).toEqual({ origin: `https://${NAME}`, listening: [], error: null });
    await expect(ask(port, `${NAME}:${port}`)).rejects.toThrow();
  });

  it("answers the desktop app's message with the state it applied, and ignores other messages", async () => {
    const port = await freePortBlock([0]);
    share = createTailnetShare({ port: () => port, handle: async () => {}, attach: () => {} });
    await share.start();
    const answers: object[] = [];
    expect(share.receive({ type: "openmausbot:other" }, (answer) => answers.push(answer))).toBe(false);
    const replied = new Promise<object>((resolve) => share!.receive({ type: "openmausbot:tailnet-share", share: { name: NAME, served: `https://${NAME}` } }, resolve));
    expect(await replied).toEqual({ type: "openmausbot:tailnet-share-state", origin: `https://${NAME}`, listening: [], error: null });
    expect(answers).toEqual([]);
  });
});
