import { afterEach, describe, expect, it, vi } from "vitest";

import { RelayClient } from "../../src/e2e/relay-client.ts";

class ControlSocket {
  static readonly OPEN = 1;
  static sockets: ControlSocket[] = [];
  readonly readyState = ControlSocket.OPEN;
  readonly sent: string[] = [];
  readonly closed: number[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number; reason: string }) => void;

  constructor(readonly url: string) { ControlSocket.sockets.push(this); }
  send(data: string): void { this.sent.push(data); }
  close(code: number): void { this.closed.push(code); }
  message(data: unknown): void { this.onmessage?.({ data: JSON.stringify(data) }); }
  refuse(): void { this.onclose?.({ code: 4401, reason: "" }); }
}

const clients: RelayClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.stop();
  ControlSocket.sockets = [];
  vi.unstubAllGlobals();
});

describe("relay token recovery", () => {
  it.each([false, true])("keeps liveness checks after a refreshed token changes nodes: %s", (changeNodes) => {
    vi.stubGlobal("WebSocket", ControlSocket);
    const rejected = vi.fn();
    const client = new RelayClient({
      nodes: ["first.example"], token: "expired", admissionSet: () => [],
      accept: () => null, tokenRejected: rejected,
    });
    clients.push(client);
    client.start();
    ControlSocket.sockets[0]!.refuse();
    expect(rejected).toHaveBeenCalledOnce();

    client.setToken("refreshed", changeNodes ? ["second.example"] : undefined);
    const connection = ControlSocket.sockets[1]!;
    connection.message({ t: "hello" });
    expect(client.node).toBe(changeNodes ? "second.example" : "first.example");

    const before = connection.sent.length;
    client.checkAlive();
    expect(connection.sent.slice(before).map((text) => JSON.parse(text))).toEqual([
      { t: "auth", v: 1, token: "refreshed" },
    ]);

    client.setToken("renewed-again");
    expect(ControlSocket.sockets).toHaveLength(2);
    expect(JSON.parse(connection.sent.at(-1)!)).toEqual({ t: "auth", v: 1, token: "renewed-again" });
  });
});
