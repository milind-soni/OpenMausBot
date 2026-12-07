import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DevPreviewCheck } from "../../shared/dev-preview.ts";
import { refusalFor, type EgressRules } from "../browser/egress/policy.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { acceptsConnections, createBrowserPreviewRoutes, loopbackAddresses, type BrowserPreviewRouteDeps } from "./browser-preview.ts";
import { dispatchRoutes } from "./table.ts";

const LOOPBACK = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const servers: Array<Server | TcpServer> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A stand-in dev server on a free loopback port; `stop` closes it as a person stopping `pnpm dev` would. */
async function devServer(): Promise<{ port: number; stop(): Promise<void> }> {
  const server = createTcpServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, stop: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const desktopRules = (ownPorts: readonly number[] = []): EgressRules => ({
  host: "desktop", ownPort: (port) => ownPorts.includes(port), botPort: async () => false, localNetwork: true, allowed: () => false,
});

async function serve(over: Partial<BrowserPreviewRouteDeps> = {}) {
  const deps: BrowserPreviewRouteDeps = {
    audience: (_auth, threadId) => (threadId === "t-hidden" ? null : "team"),
    browserOn: (botId) => (botId === "pepper" ? true : botId === "basil" ? false : null),
    machine: () => "MSI",
    apart: () => null,
    refusal: (target, addresses) => refusalFor(target, addresses.map((address) => ({ address })), desktopRules()),
    ...over,
  };
  const routes = [createBrowserPreviewRoutes(deps)];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://fixture.test");
    void dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: LOOPBACK, json, readBody })
      .then((answered) => { if (!answered) json(res, 404, { error: "unrouted" }); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = async (target: string, { bot = "pepper", thread = "t1", method = "GET", open = false } = {}) => {
    const response = await fetch(`${origin}/api/bots/${bot}/browser/preview?${new URLSearchParams({ threadId: thread, url: target, ...(open ? { open: "1" } : {}) })}`, { method });
    return { status: response.status, body: await response.json() as DevPreviewCheck & { error?: string } };
  };
  return { ask };
}

describe("GET /api/bots/:botId/browser/preview", () => {
  it("says a dev server on a non-default port runs on this machine, under the address as written", async () => {
    const dev = await devServer();
    expect(dev.port).not.toBe(5173);
    const { ask } = await serve();
    const answer = await ask(`http://localhost:${dev.port}/dashboard?tab=2`);
    expect(answer).toEqual({ status: 200, body: { state: "running", url: `http://localhost:${dev.port}/dashboard?tab=2`, machine: "MSI" } });
    expect((await ask(`http://127.0.0.1:${dev.port}/`)).body.state).toBe("running");
  });

  it("says the server stopped once it no longer listens", async () => {
    const dev = await devServer();
    const { ask } = await serve();
    expect((await ask(`http://localhost:${dev.port}/`)).body.state).toBe("running");
    await dev.stop();
    expect((await ask(`http://localhost:${dev.port}/`)).body).toEqual({ state: "stopped", url: `http://localhost:${dev.port}/`, machine: "MSI" });
  });

  it("reads a server printed as listening on every address as localhost", async () => {
    const dev = await devServer();
    const { ask } = await serve();
    expect((await ask(`http://0.0.0.0:${dev.port}/`)).body).toEqual({ state: "running", url: `http://localhost:${dev.port}/`, machine: "MSI" });
  });

  it("looks on both loopback families for localhost and on the one written otherwise", async () => {
    const seen: string[] = [];
    const { ask } = await serve({ listening: async (address, port) => { seen.push(`${address}:${port}`); return address === "::1"; } });
    expect((await ask("http://localhost:4321/")).body.state).toBe("running");
    expect(seen).toEqual(["127.0.0.1:4321", "::1:4321"]);
    seen.length = 0;
    expect((await ask("http://127.0.0.1:4321/")).body.state).toBe("stopped");
    expect(seen).toEqual(["127.0.0.1:4321"]);
    expect(loopbackAddresses("[::1]")).toEqual(["::1"]);
  });

  it("refuses OpenMausBot's own ports and ports the browser's other rules shut", async () => {
    const dev = await devServer();
    const own = await serve({ refusal: (target, addresses) => refusalFor(target, addresses.map((address) => ({ address })), desktopRules([dev.port])) });
    expect((await own.ask(`http://localhost:${dev.port}/`)).body).toEqual({ state: "unavailable", reason: "omb-port", url: `http://localhost:${dev.port}/`, machine: "MSI" });
    const shut = await serve({ refusal: async () => "local-network" });
    expect((await shut.ask(`http://localhost:${dev.port}/`)).body).toMatchObject({ state: "unavailable", reason: "refused" });
  });

  it("never tells whether a port no bot opened on a server listens: it reads as stopped, unprobed", async () => {
    const other = await devServer();
    const listening = vi.fn(acceptsConnections);
    const serverRules: EgressRules = { ...desktopRules(), host: "server", localNetwork: false, botPort: async () => false };
    const { ask } = await serve({ listening, refusal: (target, addresses) => refusalFor(target, addresses.map((address) => ({ address })), serverRules) });
    expect((await ask(`http://localhost:${other.port}/`)).body).toEqual({ state: "stopped", url: `http://localhost:${other.port}/`, machine: "MSI" });
    expect(listening).not.toHaveBeenCalled();
  });

  it("shows a bot's own dev server on a server once its listener is the bot's", async () => {
    const dev = await devServer();
    const serverRules: EgressRules = { ...desktopRules(), host: "server", localNetwork: false, botPort: async (port) => port === dev.port };
    const { ask } = await serve({ refusal: (target, addresses) => refusalFor(target, addresses.map((address) => ({ address })), serverRules) });
    expect((await ask(`http://localhost:${dev.port}/`)).body.state).toBe("running");
  });

  it("never looks at the port when the bot's browser is off or runs apart from its commands", async () => {
    const listening = vi.fn(async () => true);
    const off = await serve({ listening });
    expect((await off.ask("http://localhost:5173/", { bot: "basil" })).body).toEqual({ state: "unavailable", reason: "browser-off", url: "http://localhost:5173/", machine: "MSI" });
    for (const apart of ["sandbox", "cloud"] as const) {
      const route = await serve({ listening, apart: () => apart });
      expect((await route.ask("http://localhost:5173/")).body).toMatchObject({ state: "unavailable", reason: apart });
    }
    expect(listening).not.toHaveBeenCalled();
  });

  it("refuses addresses off this machine, oversized ones, unseen conversations, unknown bots and other methods", async () => {
    const listening = vi.fn(async () => true);
    const { ask } = await serve({ listening });
    for (const target of ["http://192.168.1.5:5173/", "https://example.com/", "file:///etc/passwd", "http://user:pw@localhost:5173/", `http://localhost:5173/${"a".repeat(2_100)}`, ""]) {
      expect((await ask(target)).status, target.slice(0, 40)).toBe(400);
    }
    expect((await ask("http://localhost:5173/", { thread: "t-hidden" })).status).toBe(404);
    expect((await ask("http://localhost:5173/", { bot: "nobody" })).status).toBe(404);
    expect((await ask("http://localhost:5173/", { method: "POST" })).status).toBe(405);
    expect(listening).not.toHaveBeenCalled();
  });
});

describe("a dev server on the person's computer, from a chat on their own server", () => {
  const serverRules: EgressRules = { ...desktopRules(), host: "server", localNetwork: false, botPort: async () => false };
  const onServer = { machine: () => "VPS", refusal: (target: { host: string; port: number }, addresses: readonly string[]) => refusalFor(target, addresses.map((address) => ({ address })), serverRules) };
  const lentComputer = (answer: "join" | "failed" | "refused") => {
    const asked: number[] = [];
    const cancel = vi.fn();
    return { asked, cancel, route: { machine: "MSI", open: async (port: number) => { asked.push(port); return answer === "join" ? { join: () => {}, cancel } : answer === "failed" ? { failed: "refused" } : { refused: "port" }; } } };
  };

  it("runs on that computer when it answers there, and lets the bots' browsers open that one port once the person opens it", async () => {
    const msi = lentComputer("join");
    const lendPreview = vi.fn();
    const listening = vi.fn(async () => true);
    const { ask } = await serve({ ...onServer, listening, lent: () => msi.route, lendPreview });
    expect((await ask("http://localhost:5174/app")).body).toEqual({ state: "running", url: "http://localhost:5174/app", machine: "MSI" });
    expect(msi.asked).toEqual([5174]);
    expect(msi.cancel, "only looked at, nothing kept open").toHaveBeenCalledOnce();
    expect(lendPreview, "a check alone opens nothing to the bots' browsers").not.toHaveBeenCalled();
    expect((await ask("http://localhost:5174/app", { open: true })).body).toEqual({ state: "running", url: "http://localhost:5174/app", machine: "MSI" });
    expect(lendPreview).toHaveBeenCalledOnce();
    expect(lendPreview.mock.calls[0]![0], "the previewed port only").toBe(5174);
    expect(lendPreview.mock.calls[0]![1]()).toBe(msi.route);
    expect(listening, "nothing here is probed").not.toHaveBeenCalled();
  });

  it("reads as stopped where it stopped there, nobody lends, or the viewer isn't the person whose computer it is", async () => {
    const lendPreview = vi.fn();
    const endPreview = vi.fn();
    for (const lent of [() => lentComputer("failed").route, () => lentComputer("refused").route, () => null]) {
      const { ask } = await serve({ ...onServer, lent, lendPreview, endPreview });
      expect((await ask("http://localhost:5174/")).body).toEqual({ state: "stopped", url: "http://localhost:5174/", machine: "VPS" });
      expect((await ask("http://localhost:5174/", { open: true })).body).toEqual({ state: "stopped", url: "http://localhost:5174/", machine: "VPS" });
    }
    expect(lendPreview).not.toHaveBeenCalled();
    expect(endPreview.mock.calls, "a server stopped on that computer closes its port to the bots' browsers").toEqual([[5174], [5174], [5174], [5174]]);
  });

  it("still runs on that computer while this server's sandbox is on, and says sandbox only where it doesn't answer", async () => {
    const msi = lentComputer("join");
    const lendPreview = vi.fn();
    const sandboxed = { ...onServer, apart: () => "sandbox" as const, lendPreview };
    expect((await (await serve({ ...sandboxed, lent: () => msi.route })).ask("http://localhost:5174/", { open: true })).body).toEqual({ state: "running", url: "http://localhost:5174/", machine: "MSI" });
    expect(lendPreview).toHaveBeenCalledOnce();
    for (const lent of [() => lentComputer("failed").route, () => null]) {
      expect((await (await serve({ ...sandboxed, lent })).ask("http://localhost:5174/", { open: true })).body).toMatchObject({ state: "unavailable", reason: "sandbox" });
    }
    expect(lendPreview).toHaveBeenCalledOnce();
  });

  it("never asks that computer about a port this server opens itself or keeps for OpenMausBot", async () => {
    const msi = lentComputer("join");
    const dev = await devServer();
    const mine: EgressRules = { ...serverRules, botPort: async (port) => port === dev.port, ownPort: (port) => port === 8799 };
    const { ask } = await serve({ ...onServer, refusal: (target, addresses) => refusalFor(target, addresses.map((address) => ({ address })), mine), lent: () => msi.route });
    expect((await ask(`http://localhost:${dev.port}/`)).body).toMatchObject({ state: "running", machine: "VPS" });
    expect((await ask("http://localhost:8799/")).body).toMatchObject({ state: "unavailable", reason: "omb-port" });
    expect(msi.asked).toEqual([]);
  });
});

describe("acceptsConnections", () => {
  it("tells a listening port from a closed one", async () => {
    const dev = await devServer();
    expect(await acceptsConnections("127.0.0.1", dev.port)).toBe(true);
    await dev.stop();
    expect(await acceptsConnections("127.0.0.1", dev.port)).toBe(false);
  });
});
