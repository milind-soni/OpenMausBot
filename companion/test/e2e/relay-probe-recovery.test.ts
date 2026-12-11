import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("ws", () => ({ WebSocket: class { constructor(url: string) { return new globalThis.WebSocket(url); } } }));

import { RelayClient } from "../../src/e2e/relay-client.ts";

class ControlSocket {
  static readonly OPEN = 1;
  static sockets: ControlSocket[] = [];
  readonly readyState = ControlSocket.OPEN;
  readonly closed: number[] = [];
  terminated = false;
  readonly url: string;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number; reason: string }) => void;

  constructor(url: string) { this.url = url; ControlSocket.sockets.push(this); }
  send(): void {}
  close(code: number): void { this.closed.push(code); }
  terminate(): void { this.terminated = true; }
  hello(): void { this.onmessage?.({ data: JSON.stringify({ t: "hello" }) }); }
  fail(): void { this.onclose?.({ code: 1011, reason: "" }); }
}

const clients: RelayClient[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", ControlSocket);
});
afterEach(() => {
  for (const client of clients.splice(0)) client.stop();
  ControlSocket.sockets = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function probingFirstNode() {
  const client = new RelayClient({
    nodes: ["first.example", "second.example"], token: "grant", admissionSet: () => [],
    accept: () => null, tokenRejected: () => {}, random: () => 0.5,
    timing: { backoffMs: [0], helloTimeoutMs: 10, firstNodeRetryMs: 20 },
  });
  clients.push(client);
  client.start();
  ControlSocket.sockets[0]!.fail();
  await vi.advanceTimersByTimeAsync(0);
  const fallback = ControlSocket.sockets[1]!;
  fallback.hello();
  await vi.advanceTimersByTimeAsync(20);
  const probe = ControlSocket.sockets[2]!;
  expect(probe.url).toBe("wss://first.example/v1/host");
  expect(client.node).toBe("second.example");
  return { client, fallback, probe };
}

describe("returning from a fallback relay", () => {
  it.each([false, true])("retires an old probe on redial, with changed nodes: %s", async (changeNodes) => {
    const { client, probe } = await probingFirstNode();
    if (changeNodes) client.setToken("next-grant", ["new.example"]);
    else client.redial();
    const active = ControlSocket.sockets[3]!;
    expect(probe.terminated).toBe(true);

    probe.hello();
    expect(client.status).toBe("connecting");
    expect(active.closed).toEqual([]);
    active.hello();
    expect(client.node).toBe(changeNodes ? "new.example" : "first.example");
  });

  it("retries a silent primary probe while keeping the fallback connected", async () => {
    const { client, fallback, probe } = await probingFirstNode();
    await vi.advanceTimersByTimeAsync(10);
    expect(probe.terminated).toBe(true);
    expect(fallback.closed).toEqual([]);
    expect(client.node).toBe("second.example");
    probe.hello();
    expect(client.node).toBe("second.example");

    await vi.advanceTimersByTimeAsync(20);
    const nextProbe = ControlSocket.sockets[3]!;
    expect(nextProbe.url).toBe("wss://first.example/v1/host");
    nextProbe.hello();
    expect(client.node).toBe("first.example");
    expect(fallback.closed).toEqual([1000]);
    await vi.advanceTimersByTimeAsync(10);
    expect(nextProbe.closed).toEqual([]);
  });

  it("leaves no primary probe or retry after stop", async () => {
    const { client, probe } = await probingFirstNode();
    client.stop();
    probe.hello();
    await vi.advanceTimersByTimeAsync(100);
    expect(probe.terminated).toBe(true);
    expect(client.status).toBe("off");
    expect(ControlSocket.sockets).toHaveLength(3);
  });

  it("retries a failed primary probe without closing the replacement", async () => {
    const { client, probe } = await probingFirstNode();
    probe.fail();
    await vi.advanceTimersByTimeAsync(20);
    const nextProbe = ControlSocket.sockets[3]!;
    nextProbe.hello();
    await vi.advanceTimersByTimeAsync(10);
    expect(client.node).toBe("first.example");
    expect(nextProbe.closed).toEqual([]);
    expect(ControlSocket.sockets).toHaveLength(4);
  });

  it("keeps a recovered primary when the fallback had queued another dial", async () => {
    const { client, fallback, probe } = await probingFirstNode();
    fallback.fail();
    probe.hello();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.node).toBe("first.example");
    expect(ControlSocket.sockets).toHaveLength(3);
    expect(probe.closed).toEqual([]);
  });
});
