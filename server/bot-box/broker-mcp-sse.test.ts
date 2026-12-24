import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RemoteMcpSpec } from "../contracts.ts";
import { RemoteMcpClient } from "../mcp-http.ts";
import { startFakeHttpMcp, type FakeHttpMcp, type FakeHttpMcpOptions } from "../testing/fake-http-mcp-server.ts";
import { openBridge } from "./box-bridge.ts";
import type { BoxBroker } from "./box.ts";
import { brokerRemoteMcp, forgetBrokeredMcp } from "./broker-mcp.ts";
import { openCredentialBroker, type CredentialBroker } from "./broker.ts";

describe.skipIf(process.platform === "win32")("legacy SSE through the credential broker", () => {
  let dir = "";
  let credentials: CredentialBroker | undefined;
  let bridge: Server | undefined;
  let server: FakeHttpMcp | undefined;
  let client: RemoteMcpClient | undefined;

  afterEach(async () => {
    await client?.close();
    await credentials?.close();
    await new Promise((resolve) => bridge ? bridge.close(resolve) : resolve(undefined));
    await server?.close();
    forgetBrokeredMcp();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function start(options: FakeHttpMcpOptions, headers: Record<string, string> = {}) {
    server = await startFakeHttpMcp({ transport: "sse", exactPath: true, ...options });
    dir = mkdtempSync(join(tmpdir(), "omb-broker-sse-"));
    credentials = await openCredentialBroker({ socketPath: join(dir, "b.sock") });
    bridge = await openBridge({ port: 0, socket: credentials.socketPath });
    const broker: BoxBroker = { port: (bridge.address() as AddressInfo).port, mintForThread: credentials.mintForThread,
      touchThread: credentials.touchThread, updateThreadGrants: credentials.updateThreadGrants, revoke: credentials.revoke, revokeThread: credentials.revokeThread, lookup: credentials.lookup };
    const spec = brokerRemoteMcp({ orders: { type: "sse", url: server.url, headers } },
      { botId: "bot", threadId: "thread" }, broker).orders as RemoteMcpSpec;
    expect(spec.headers).toEqual({});
    client = new RemoteMcpClient(spec);
    return client;
  }

  it("initializes and calls a tool at the server's absolute message path", async () => {
    const headers = { authorization: "Bearer fixture-only-key" };
    const remote = await start({ requireHeaders: headers, tools: [{ name: "lookup_order" }] }, headers);
    const signal = AbortSignal.timeout(5_000);
    await remote.initialize("engine", signal);
    expect(await remote.request("tools/list", {}, signal)).toMatchObject({ tools: [{ name: "lookup_order" }] });
    expect(await remote.request("tools/call", { name: "lookup_order", arguments: { id: "1042" } }, signal))
      .toEqual({ content: [{ type: "text", text: "remote execution recorded" }] });
    expect(server!.calls).toEqual([{ name: "lookup_order", arguments: { id: "1042" } }]);
    expect(server!.seenPaths[0]).toBe("/sse");
    expect(server!.seenPaths.slice(1).every((path) => path === "/messages")).toBe(true);
    expect(server!.seenHeaders.every((seen) => seen.authorization === headers.authorization)).toBe(true);
  });

  it("returns a tool-call authentication failure instead of hiding it in a discarded POST body", async () => {
    const remote = await start({ guard: "tools/call", requireHeader: { name: "authorization", value: "Bearer fixture-only-key" },
      tools: [{ name: "lookup_order" }] });
    const signal = AbortSignal.timeout(5_000);
    await remote.initialize("engine", signal);
    await expect(remote.request("tools/call", { name: "lookup_order", arguments: {} }, signal))
      .rejects.toMatchObject({ kind: "status", status: 401 });
    expect(signal.aborted).toBe(false);
    expect(server!.calls).toEqual([]);
  });
});
