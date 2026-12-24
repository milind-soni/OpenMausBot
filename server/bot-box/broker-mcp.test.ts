import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DATA_DIR, saveConfig } from "../config.ts";
import type { RemoteMcpSpec } from "../contracts.ts";
import { RemoteMcpClient } from "../mcp-http.ts";
import { probeMcpServer, SIGN_IN_CHECK_TOOL } from "../mcp-probe.ts";
import { startFakeHttpMcp } from "../testing/fake-http-mcp-server.ts";
import { BOX_BROKER_PORT, type BoxBroker } from "./box.ts";
import { brokerRemoteMcp, forgetBrokeredMcp, mcpGrantName, mcpReconnectLine, retryBrokeredMcp } from "./broker-mcp.ts";
import { openCredentialBroker, type CredentialBroker } from "./broker.ts";

const custom = {
  notion: { type: "http" as const, url: "https://mcp.notion.example/mcp", headers: { authorization: "Bearer notion-secret" } },
  files: { command: "npx", args: ["files-mcp"], env: { FILES_TOKEN: "stdio-secret" } },
};

describe("remote MCP servers through the broker", () => {
  let dir: string, credentials: CredentialBroker;
  afterEach(async () => { await credentials?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); forgetBrokeredMcp(); });
  // The broker listens on a unix socket, which Windows refuses at a file path; the box runs only on a Linux Cloud home
  // (detect.ts says "not-linux" anywhere else), so Windows gets "off" below.
  const withBroker = it.skipIf(process.platform === "win32");
  const broker = async (): Promise<BoxBroker> => {
    dir = mkdtempSync(join(tmpdir(), "omb-bmcp-"));
    credentials = await openCredentialBroker({ socketPath: join(dir, "b.sock") });
    return { port: BOX_BROKER_PORT, mintForThread: credentials.mintForThread, touchThread: credentials.touchThread, updateThreadGrants: credentials.updateThreadGrants, revoke: credentials.revoke, revokeThread: credentials.revokeThread, lookup: credentials.lookup };
  };

  withBroker("moves a URL server's headers to the broker and leaves stdio servers alone", async () => {
    const out = brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, await broker());
    expect(out.files).toEqual(custom.files);
    const notion = out.notion as { type: string; url: string; headers: Record<string, string> };
    expect(notion.type).toBe("http");
    expect(notion.headers).toEqual({});
    const match = /^http:\/\/127\.0\.0\.1:18080\/b\/(omb_t0_[a-f0-9]{48})\/mcp-notion$/.exec(notion.url);
    expect(match).not.toBeNull();
    expect(JSON.stringify(out)).not.toContain("notion-secret");
    expect(credentials.lookup(match![1]!, "mcp-notion")).toMatchObject({ ok: true, botId: "b1", threadId: "t1", grant: { upstream: "https://mcp.notion.example/mcp", headers: { authorization: "Bearer notion-secret" } } });
    expect(credentials.lookup(match![1]!, "mcp-files").ok).toBe(false);
  });

  withBroker("the same conversation keeps its token across turns and header refreshes; another conversation or changed servers get a new one", async () => {
    const b = await broker();
    const url = (servers: Record<string, unknown>) => (servers.notion as { url: string }).url;
    const token = (servers: Record<string, unknown>) => /\/b\/([^/]+)\//.exec(url(servers))![1]!;
    const first = url(brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, b));
    expect(url(brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, b))).toBe(first);
    expect(url(brokerRemoteMcp(custom, { botId: "b1", threadId: "t2" }, b))).not.toBe(first);
    const changed = { ...custom, notion: { ...custom.notion, headers: { authorization: "Bearer rotated" } } };
    expect(url(brokerRemoteMcp(changed, { botId: "b1", threadId: "t1" }, b)), "a refreshed bearer updates in place").toBe(first);
    expect(credentials.lookup(token(brokerRemoteMcp(changed, { botId: "b1", threadId: "t1" }, b)), "mcp-notion"))
      .toMatchObject({ ok: true, grant: { headers: { authorization: "Bearer rotated" } } });
    credentials.revokeThread("t1");
    expect(url(brokerRemoteMcp(changed, { botId: "b1", threadId: "t1" }, b))).not.toBe(first);
    expect(credentials.stats().tokens).toBe(2);
  });

  withBroker("a token the conversation stops using is revoked, so an old server's headers can't be used through it", async () => {
    const b = await broker();
    const token = (servers: Record<string, unknown>) => /\/b\/([^/]+)\//.exec((servers.notion as { url: string }).url)![1]!;
    const first = token(brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, b));
    const changed = { ...custom, notion: { ...custom.notion, headers: { authorization: "Bearer rotated" } } };
    const second = token(brokerRemoteMcp(changed, { botId: "b1", threadId: "t1" }, b));
    expect(second, "a header refresh keeps the conversation's token").toBe(first);
    // The next turn slides the conversation's token; a removed server's grant goes with it.
    brokerRemoteMcp(changed, { botId: "b1", threadId: "t1" }, b);
    expect(credentials.lookup(first, "mcp-notion")).toMatchObject({ ok: true, grant: { headers: { authorization: "Bearer rotated" } } });
    brokerRemoteMcp({ files: custom.files }, { botId: "b1", threadId: "t1" }, b);
    expect(credentials.lookup(second, "mcp-notion")).toMatchObject({ ok: false, error: "unknown_token" });
    expect(credentials.stats().tokens).toBe(0);
  });

  withBroker("saving a changed or removed server in Settings revokes the tokens that carried its headers", async () => {
    const b = await broker();
    const token = (servers: Record<string, unknown>, name = "notion") => /\/b\/([^/]+)\//.exec((servers[name] as { url: string }).url)![1]!;
    const other = { linear: { type: "http" as const, url: "https://mcp.linear.example/mcp", headers: { authorization: "Bearer linear-secret" } } };
    rmSync(join(DATA_DIR, "config.json"), { force: true });
    saveConfig({ mcpServers: { ...custom, ...other } });
    try {
      const notion = token(brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, b));
      const linear = token(brokerRemoteMcp(other, { botId: "b1", threadId: "t2" }, b), "linear");
      saveConfig({ mcpServers: { ...custom, ...other } });
      expect(credentials.lookup(notion, "mcp-notion").ok).toBe(true);
      saveConfig({ mcpServers: { ...other } });
      expect(credentials.lookup(notion, "mcp-notion")).toMatchObject({ ok: false, error: "unknown_token" });
      expect(credentials.lookup(linear, "mcp-linear").ok).toBe(true);
    } finally { rmSync(join(DATA_DIR, "config.json"), { force: true }); }
  });

  withBroker("keeps a token while a server's app stays as it was, and gives a new one once when it becomes connected, never for a server sent credentials", async () => {
    const b = await broker();
    let connected = false;
    const appFor = () => ({ slug: "gmail", label: "Gmail", connected });
    const servers = { gmail: { type: "http" as const, url: "https://gmailmcp.googleapis.com/mcp/v1", headers: {} } };
    const url = (out: Record<string, unknown>, name: string) => (out[name] as { url: string }).url;
    const token = (address: string) => /\/b\/(omb_t0_[a-f0-9]{48})\//.exec(address)![1]!;
    const turn = { botId: "b1", threadId: "t1" };
    const first = url(brokerRemoteMcp(servers, turn, b, appFor), "gmail");
    expect(credentials.lookup(token(first), "mcp-gmail")).toMatchObject({ ok: true, grant: { mcpApp: { slug: "gmail", label: "Gmail", connected: false } } });
    expect(url(brokerRemoteMcp(servers, turn, b, appFor), "gmail"), "the app as it was").toBe(first);
    connected = true;
    const second = url(brokerRemoteMcp(servers, turn, b, appFor), "gmail");
    expect(second, "the app became connected").not.toBe(first);
    expect(credentials.lookup(token(second), "mcp-gmail")).toMatchObject({ ok: true, grant: { mcpApp: { connected: true } } });
    expect(url(brokerRemoteMcp(servers, turn, b, appFor), "gmail"), "then kept again").toBe(second);

    const signedIn = { gmail: { ...servers.gmail, headers: { authorization: "Bearer gmail-token" } } };
    const other = { botId: "b1", threadId: "t2" };
    connected = false;
    const kept = url(brokerRemoteMcp(signedIn, other, b, appFor), "gmail");
    expect(credentials.lookup(token(kept), "mcp-gmail")).toMatchObject({ ok: true, grant: { mcpServer: "gmail" } });
    expect((credentials.lookup(token(kept), "mcp-gmail") as { grant: { mcpApp?: unknown } }).grant.mcpApp).toBeUndefined();
    connected = true;
    expect(url(brokerRemoteMcp(signedIn, other, b, appFor), "gmail"), "a server sent credentials never carries the app").toBe(kept);
  });

  withBroker("gives a conversation a new token after a URL server failed as its engine started, so the engine reconnects", async () => {
    const b = await broker();
    const url = (servers: Record<string, unknown>) => (servers.notion as { url: string }).url;
    const first = url(brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, b));
    brokerRemoteMcp(custom, { botId: "b1", threadId: "t2" }, b);
    expect(retryBrokeredMcp({ botId: "b1", threadId: "t1" }, ["files"]), "a command server is checked elsewhere").toEqual([]);
    expect(retryBrokeredMcp({ botId: "b1", threadId: "t9" }, ["notion"]), "a conversation with nothing brokered").toEqual([]);
    expect(url(brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, b)), "nothing failed here: same token, same warm engine").toBe(first);
    expect(retryBrokeredMcp({ botId: "b1", threadId: "t1" }, ["notion", "files"])).toEqual(["notion"]);
    const token = (link: string) => /\/b\/([^/]+)\//.exec(link)![1]!;
    expect(credentials.lookup(token(first), "mcp-notion").ok, "the turn that reported it keeps its token to the end").toBe(true);
    const next = url(brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, b));
    expect(next, "a new token, so the engine's server list changes and it starts again").not.toBe(first);
    expect(credentials.lookup(token(first), "mcp-notion"), "and the next turn revokes the old one").toMatchObject({ ok: false, error: "unknown_token" });
    expect(url(brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, b)), "then kept again").toBe(next);
  });

  it("says which servers didn't connect, and that they connect again on the next message", () => {
    expect(mcpReconnectLine(["notion"])).toBe("The MCP server notion didn't connect, so its tools weren't available this time. It connects again on your next message.");
    expect(mcpReconnectLine(["notion", "hq", "mail"])).toBe("The MCP servers notion, hq, and mail didn't connect, so their tools weren't available this time. They connect again on your next message.");
  });

  withBroker("takes a gateway's two service-token headers to it, while the engine's server list holds neither", async () => {
    const id = "id-5c1d.access", secret = "secret-0f9e8d7c6b5a";
    const gateway = await startFakeHttpMcp({ tools: [{ name: "lookup_order" }], requireHeaders: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } });
    const b = await broker();
    // In a box the broker's port is a loopback bridge to its socket; a TCP listener stands in for that bridge here.
    const bridge = createServer((socket) => {
      const upstream = connect(credentials.socketPath);
      socket.pipe(upstream).pipe(socket);
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
    try {
      const custom = { orders: { type: "http" as const, url: gateway.url, headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } } };
      const out = brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, { ...b, port: (bridge.address() as AddressInfo).port });
      const orders = out.orders as RemoteMcpSpec;
      expect(orders.headers).toEqual({});
      expect(JSON.stringify(out)).not.toContain(id);
      expect(JSON.stringify(out)).not.toContain(secret);

      expect(await probeMcpServer({ ...custom.orders, headers: {}, enabled: true })).toMatchObject({ ok: false, reason: "keys", status: 403 });
      expect(await probeMcpServer({ ...orders, enabled: true })).toMatchObject({ ok: true, tools: [{ name: "lookup_order" }] });
      const client = new RemoteMcpClient({ ...orders, headers: { "CF-Access-Client-Secret": "the engine's own guess" } });
      const signal = AbortSignal.timeout(10_000);
      await client.initialize("engine", signal);
      expect(await client.request("tools/call", { name: "lookup_order", arguments: { id: "1042" } }, signal)).toEqual({ content: [{ type: "text", text: "remote execution recorded" }] });
      await client.close();
      expect(gateway.calls).toEqual([{ name: SIGN_IN_CHECK_TOOL, arguments: {} }, { name: "lookup_order", arguments: { id: "1042" } }]);
      expect(gateway.seenHeaders.filter((headers) => headers["cf-access-client-id"] === id && headers["cf-access-client-secret"] === secret).length).toBeGreaterThanOrEqual(3);
    } finally {
      await new Promise((resolve) => bridge.close(resolve));
      await gateway.close();
    }
  });

  it("off: the servers come back untouched", () => {
    expect(brokerRemoteMcp(custom, { botId: "b1", threadId: "t1" }, null)).toBe(custom);
    expect(mcpGrantName("My Server!")).toBe("mcp-my-server-");
  });
});
