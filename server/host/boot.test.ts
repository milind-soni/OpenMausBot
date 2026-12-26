// The boot walk must invoke the startup hook once even when an earlier bind
// attempt failed, and it must publish the bound-port request state inside the
// listen callback — before the webhook walk and before the first request.
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { sessionCookieName } from "../request-auth.ts";
import { freePortBlock } from "../testing/ports.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { WebhookManager } from "../webhooks.ts";
import { bootServer, type ServerBoot } from "./boot.ts";

const HOST = "127.0.0.1";
const ENVIRONMENT_ID = "boot-fixture";

const servers: Array<Server | TcpServer> = [];

function holdPort(port: number): Promise<TcpServer> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.once("error", reject);
    server.listen(port, HOST, () => resolve(server));
    servers.push(server);
  });
}

function mainListener(): Server {
  const server = createServer((_req, res) => res.end());
  servers.push(server);
  return server;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
});

describe("bootServer", () => {
  it("reports only pinned listener collisions and propagates async startup errors", async () => {
    const port = await freePortBlock([0, 1, 2, 3]);
    await holdPort(port);
    const onPortConflict = vi.fn((): never => { throw new Error("pinned conflict"); });
    const server = mainListener();
    const failure = Object.assign(new Error("box startup failed"), { code: "EADDRINUSE" });
    const onListening = vi.fn(async () => { throw failure; });
    const deps = {
      server, host: HOST, port, pinned: true, onListening, onPortConflict,
      assignPort: () => {}, environmentId: ENVIRONMENT_ID,
      sessions: {} as SessionRegistry, closeSessionStreams: () => {},
      webhooks: {} as WebhookManager, webhookClaimRequest: () => () => {},
    };
    await expect(bootServer({ ...deps, port: 65_535 })).rejects.toThrow("OMB_WEBHOOK_PORT");
    expect(server.listening).toBe(false);
    await expect(bootServer(deps)).rejects.toThrow("pinned conflict");
    expect(onPortConflict).toHaveBeenCalledWith(port);
    expect(onListening).not.toHaveBeenCalled();
    await expect(bootServer({ ...deps, pinned: false, port: port + 1 })).rejects.toBe(failure);
    expect(server.listening).toBe(false);
    expect(onPortConflict).toHaveBeenCalledOnce();
    expect(onListening).toHaveBeenCalledOnce();
  });

  it("invokes the startup hook once after a failed first bind", async () => {
    const base = await freePortBlock([0, 1, 2]);
    await holdPort(base);
    const onListening = vi.fn();
    const bound = await bootServer({
      server: mainListener(),
      host: HOST,
      port: base,
      webhookPort: base + 2,
      pinned: false,
      assignPort: () => {},
      onListening,
      environmentId: ENVIRONMENT_ID,
      sessions: {} as SessionRegistry,
      closeSessionStreams: () => {},
      webhooks: {} as WebhookManager,
      webhookClaimRequest: () => () => {},
      log: () => {},
      error: () => {},
    });
    expect(bound.port).toBe(base + 1);
    // The failed attempt's listen callback must be removed: left registered it
    // fires with the successful attempt's and the hook runs twice.
    expect(onListening).toHaveBeenCalledTimes(1);
    bound.webhookIngress?.server.close();
  });

  it("publishes the bound-port session state inside the listen callback, before the webhook bind", async () => {
    const base = await freePortBlock([0, 1, 2]);
    const states: Pick<ServerBoot, "sessionCookie" | "workspaceAccess" | "workspaceAccessTimer" | "webhookIngressStatus">[] = [];
    let ingressAvailableAtHook: boolean | undefined, ingressStartingAtHook: boolean | undefined;
    const bound = await bootServer({
      server: mainListener(),
      host: HOST,
      port: base,
      webhookPort: base + 1,
      pinned: false,
      assignPort: () => {},
      onBoundState: (state) => states.push(state),
      onListening: () => { const status = states[0]?.webhookIngressStatus(); ingressAvailableAtHook = status?.available; ingressStartingAtHook = status?.starting; },
      environmentId: ENVIRONMENT_ID,
      sessions: {} as SessionRegistry,
      closeSessionStreams: () => {},
      webhooks: {} as WebhookManager,
      webhookClaimRequest: () => () => {},
      log: () => {},
      error: () => {},
    });
    expect(states).toHaveLength(1);
    // The published cookie is keyed on the resolved port, and it is already
    // published when the startup hook (and any in-flight request) runs.
    expect(states[0]!.sessionCookie).toBe(sessionCookieName(base, ENVIRONMENT_ID));
    expect(ingressAvailableAtHook).toBe(false);
    // While the receiver walk is still pending the status must read starting:
    // the launcher relaunches a child on a bare unavailable answer.
    expect(ingressStartingAtHook).toBe(true);
    expect(bound.webhookIngressStatus().available).toBe(true);
    bound.webhookIngress?.server.close();
  });

  it("reports the receiver bind error without starting once the walk fails", async () => {
    const base = await freePortBlock([0, 1]);
    await holdPort(base + 1);
    const bound = await bootServer({
      server: mainListener(),
      host: HOST,
      port: base,
      webhookPort: base + 1,
      pinned: true,
      assignPort: () => {},
      onListening: () => {},
      environmentId: ENVIRONMENT_ID,
      sessions: {} as SessionRegistry,
      closeSessionStreams: () => {},
      webhooks: {} as WebhookManager,
      webhookClaimRequest: () => () => {},
      log: () => {},
      error: () => {},
    });
    const status = bound.webhookIngressStatus();
    expect(status.available).toBe(false);
    expect(status.error).toContain("EADDRINUSE");
    expect(status.starting).toBeUndefined();
  });

  it("leaves the receiver unavailable when its port is busy instead of moving it", async () => {
    // The receiver URL is published and paired with the main port: an unpinned
    // server walks its main port forward, but the receiver keeps the port it
    // was given so a busy receiver port is reported, never silently moved.
    const base = await freePortBlock([0, 1, 2]);
    await holdPort(base + 1);
    const bound = await bootServer({
      server: mainListener(),
      host: HOST,
      port: base,
      webhookPort: base + 1,
      pinned: false,
      assignPort: () => {},
      onListening: () => {},
      environmentId: ENVIRONMENT_ID,
      sessions: {} as SessionRegistry,
      closeSessionStreams: () => {},
      webhooks: {} as WebhookManager,
      webhookClaimRequest: () => () => {},
      log: () => {},
      error: () => {},
    });
    expect(bound.port).toBe(base);
    expect(bound.webhookPort).toBe(base + 1);
    const status = bound.webhookIngressStatus();
    expect(status.available).toBe(false);
    expect(status.error).toContain("EADDRINUSE");
  });

  it("never lets the main walk take the receiver's named port", async () => {
    // A landing on the caller's receiver port swaps the pair's roles: the API
    // would answer where webhooks were published and the receiver has nowhere
    // left to bind.
    const base = await freePortBlock([0, 1, 2]);
    await holdPort(base);
    const bound = await bootServer({
      server: mainListener(),
      host: HOST,
      port: base,
      webhookPort: base + 1,
      pinned: false,
      assignPort: () => {},
      onListening: () => {},
      environmentId: ENVIRONMENT_ID,
      sessions: {} as SessionRegistry,
      closeSessionStreams: () => {},
      webhooks: {} as WebhookManager,
      webhookClaimRequest: () => () => {},
      log: () => {},
      error: () => {},
    });
    expect(bound.port).toBe(base + 2);
    expect(bound.webhookPort).toBe(base + 1);
    expect(bound.webhookIngressStatus().available).toBe(true);
    bound.webhookIngress?.server.close();
  });

  it("gives the receiver the resolved main port's neighbour when the caller named none", async () => {
    const base = await freePortBlock([0, 1, 2]);
    await holdPort(base);
    const bound = await bootServer({
      server: mainListener(),
      host: HOST,
      port: base,
      pinned: false,
      assignPort: () => {},
      onListening: () => {},
      environmentId: ENVIRONMENT_ID,
      sessions: {} as SessionRegistry,
      closeSessionStreams: () => {},
      webhooks: {} as WebhookManager,
      webhookClaimRequest: () => () => {},
      log: () => {},
      error: () => {},
    });
    expect(bound.port).toBe(base + 1);
    expect(bound.webhookPort).toBe(base + 2);
    expect(bound.webhookIngressStatus().available).toBe(true);
    bound.webhookIngress?.server.close();
  });
});
