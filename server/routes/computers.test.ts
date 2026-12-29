// The mocked removal stands in for docker-over-SSH: these tests pin which aliases may reach it.
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import * as vps from "../vps-computer.ts";
import { createComputerRoutes, type ComputerRouteDeps } from "./computers.ts";
import { PASS, type RouteContext } from "./table.ts";

vi.mock("../vps-computer.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../vps-computer.ts")>();
  return { ...actual, removeManagedVpsComputer: vi.fn() };
});

const remove = vi.mocked(vps.removeManagedVpsComputer);
const CONTAINER = "openmausbot-vps-test-abc123";

beforeEach(() => {
  remove.mockReset();
  remove.mockResolvedValue({ removed: true, name: CONTAINER });
});

function fixture(bots: BotRecord[], cfg: AppConfig) {
  // Only what the VPS remove endpoint touches; any other dependency is absent, and a route that reached for one would throw.
  const deps = {
    store: { bot: () => null, bots, sections: [] },
    cfg,
    computerProviderConfigTransitions: new Set(),
    managedBoatOwners: () => [],
    claimManagedVpsMutation: () => () => {},
    teamComputers: { list: () => [] },
    routines: () => null,
  } as unknown as ComputerRouteDeps;
  const handler = createComputerRoutes(deps);
  const postRemove = async (body: Record<string, unknown>) => {
    const sent: Array<{ status: number; body: any }> = [];
    const out = await handler({
      req: { headers: { "content-type": "application/json" } } as unknown as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL(`http://localhost/api/computers/vps/${CONTAINER}/remove`),
      path: `/api/computers/vps/${CONTAINER}/remove`,
      method: "POST",
      auth: { kind: "loopback", scopes: ["admin"] } as RequestAuth,
      json: ((_res: ServerResponse, status: number, response: unknown) => {
        sent.push({ status, body: response });
      }) as RouteContext["json"],
      readBody: (async () => body) as RouteContext["readBody"],
    });
    expect(out).not.toBe(PASS);
    expect(sent).toHaveLength(1);
    return sent[0]!;
  };
  return { postRemove };
}

const cfgWith = (sshAlias: string): AppConfig => ({ vps: { sshAlias } }) as AppConfig;
const botWith = (vpsAlias?: string): BotRecord => ({ id: "bot-1", vpsAlias }) as BotRecord;

describe("POST /api/computers/vps/:name/remove", () => {
  it("refuses an alias no bot or default uses without touching SSH", async () => {
    const { postRemove } = fixture([botWith("alpha-vps")], cfgWith("production-vps"));

    const refused = await postRemove({ confirmName: CONTAINER, alias: "foreign-vps" });

    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/default server or a bot's own SSH alias/);
    expect(remove).not.toHaveBeenCalled();
  });

  it("lets a bot's own alias and the default through to removal", async () => {
    const { postRemove } = fixture([botWith("alpha-vps")], cfgWith("production-vps"));

    const perBot = await postRemove({ confirmName: CONTAINER, alias: "alpha-vps" });

    expect(perBot.status).toBe(200);
    expect(remove).toHaveBeenCalledWith({ vps: { sshAlias: "alpha-vps" } }, [], CONTAINER, CONTAINER);

    remove.mockClear();
    const fallback = await postRemove({ confirmName: CONTAINER, alias: "production-vps" });

    expect(fallback.status).toBe(200);
    expect(remove).toHaveBeenCalledWith({ vps: { sshAlias: "production-vps" } }, [], CONTAINER, CONTAINER);
  });

  it("keeps using the default server when no alias is given", async () => {
    const cfg = cfgWith("production-vps");
    const { postRemove } = fixture([botWith("alpha-vps")], cfg);

    const removed = await postRemove({ confirmName: CONTAINER });

    expect(removed.status).toBe(200);
    expect(remove).toHaveBeenCalledWith(cfg, [], CONTAINER, CONTAINER);
  });
});

describe("per-bot Local VM routes for signed-in members", () => {
  const memberAuth = (email?: string): RequestAuth => ({
    kind: "session",
    session: { id: "s1", tokenHash: "0".repeat(64), label: "Laptop", scopes: ["client"], createdAt: 0, lastSeenAt: 0, expiresAt: 1e15, ...(email ? { email } : {}) },
    via: "cookie",
    scopes: ["client"],
  });

  function vmFixture(mode: "per-bot" | "shared" | "pool", hidden = false, level?: "view" | "chat" | "edit") {
    const bot = { id: "bot-1", threadId: "t-1", computer: "vm", ...(hidden ? { hidden: true } : {}) } as unknown as BotRecord;
    const localVmPayload = vi.fn(async () => ({ ready: true, mode, viewer_url: "/desktop-viewer#target=local%2Fbot-abc" }));
    const deps = {
      store: { bot: (id: string) => (id === "bot-1" ? bot : null), bots: [bot], sections: [] },
      cfg: { localVm: { mode } } as AppConfig,
      computerPreviewBot: (id: string) => (id === "bot-1" ? bot : null),
      localVmTargetForStatus: () => ({ key: "bot:abc", containerName: "c", workspacePath: "/tmp/w", viewerPort: 0, botId: "bot-1" }),
      localVmTargetForBot: () => ({ key: "bot:abc", containerName: "c", workspacePath: "/tmp/w", viewerPort: 0, botId: "bot-1" }),
      localVmPayload,
      boatLifecycleBusyBots: new Set(),
      computerProviderConfigTransitions: new Set(),
      managedBoatOwners: () => [],
      claimManagedVpsMutation: () => () => {},
      teamComputers: { list: () => [] },
      routines: () => null,
      ...(level ? { levelOf: () => level } : {}),
    } as unknown as ComputerRouteDeps;
    const handler = createComputerRoutes(deps);
    const call = async (method: string, path: string, auth: RequestAuth, body?: Record<string, unknown>) => {
      const sent: Array<{ status: number; body: any }> = [];
      const out = await handler({
        req: { headers: body ? { "content-type": "application/json" } : {} } as unknown as IncomingMessage,
        res: { setHeader: () => {} } as unknown as ServerResponse,
        url: new URL(`http://localhost${path}`),
        path: new URL(`http://localhost${path}`).pathname,
        method,
        auth,
        json: ((_res: ServerResponse, status: number, response: unknown) => {
          sent.push({ status, body: response });
        }) as RouteContext["json"],
        readBody: (async () => body ?? {}) as RouteContext["readBody"],
      });
      expect(out).not.toBe(PASS);
      return sent[0]!;
    };
    return { call, localVmPayload };
  }

  it("only lets the local desktop owner manage a dedicated bot's folders", async () => {
    const path = "/api/bots/bot-1/local-computer/folders";
    const owner = { kind: "loopback", scopes: ["admin"], desktopViewer: true } as RequestAuth;
    for (const method of ["GET", "PUT"]) {
      const fixture = vmFixture("per-bot");
      expect((await fixture.call(method, path, memberAuth("member@example.test"), {})).status).toBe(403);
      expect((await fixture.call(method, path, { kind: "loopback", scopes: ["admin"] }, {})).status).toBe(403);
      for (const mode of ["shared", "pool"] as const) {
        expect((await vmFixture(mode).call(method, path, owner, {})).status).toBe(409);
      }
      expect((await vmFixture("per-bot", true).call(method, path, owner, {})).status).toBe(404);
    }
  });

  it("allows a signed-in member to read their bot's Local VM status in per-bot mode, and refuses shared/pool/chat-only", async () => {
    const perBot = vmFixture("per-bot");
    expect((await perBot.call("GET", "/api/bots/bot-1/local-computer", memberAuth("member@example.test"))).status).toBe(200);
    expect(perBot.localVmPayload).toHaveBeenCalledTimes(1);
    expect((await perBot.call("GET", "/api/bots/bot-1/local-computer", memberAuth())).status).toBe(403);

    for (const mode of ["shared", "pool"] as const) {
      const nonIsolated = vmFixture(mode);
      expect((await nonIsolated.call("GET", "/api/bots/bot-1/local-computer", memberAuth("member@example.test"))).status, mode).toBe(403);
      expect((await nonIsolated.call("POST", "/api/bots/bot-1/local-computer/screenshot", memberAuth("member@example.test"), {})).status, mode).toBe(403);
      expect((await nonIsolated.call("POST", "/api/bots/bot-1/local-computer/join?controlLeaseId=lease-0123456789ab", memberAuth("member@example.test"), {})).status, mode).toBe(403);
      expect((await nonIsolated.call("POST", "/api/bots/bot-1/local-computer/start", memberAuth("member@example.test"), {})).status, mode).toBe(403);
    }
  });

  it("keeps container creation, stop, and removal admin-only even in per-bot mode", async () => {
    const perBot = vmFixture("per-bot");
    for (const action of ["run", "stop", "remove"] as const) {
      expect((await perBot.call("POST", `/api/bots/bot-1/local-computer/${action}`, memberAuth("member@example.test"), {})).status, action).toBe(403);
    }
  });

  it("refuses hidden bots for signed-in members across all per-bot Local VM routes", async () => {
    const hiddenBot = vmFixture("per-bot", true);
    const caller = memberAuth("member@example.test");
    expect((await hiddenBot.call("GET", "/api/bots/bot-1/local-computer", caller)).status).toBe(403);
    expect((await hiddenBot.call("POST", "/api/bots/bot-1/local-computer/start", caller, {})).status).toBe(403);
    expect((await hiddenBot.call("POST", "/api/bots/bot-1/local-computer/screenshot", caller, {})).status).toBe(403);
    expect((await hiddenBot.call("POST", "/api/bots/bot-1/local-computer/join?controlLeaseId=lease-0123456789ab", caller, {})).status).toBe(403);
    expect(hiddenBot.localVmPayload).not.toHaveBeenCalled();
  });

  it("opens a bot's Local VM only to a member who may chat with it or edit it, as its viewer does", async () => {
    const caller = memberAuth("member@example.test");
    const viewOnly = vmFixture("per-bot", false, "view");
    expect((await viewOnly.call("GET", "/api/bots/bot-1/local-computer", caller)).status).toBe(403);
    expect((await viewOnly.call("POST", "/api/bots/bot-1/local-computer/start", caller, {})).status).toBe(403);
    expect((await viewOnly.call("POST", "/api/bots/bot-1/local-computer/screenshot", caller, {})).status).toBe(403);
    expect((await viewOnly.call("POST", "/api/bots/bot-1/local-computer/join?controlLeaseId=lease-0123456789ab", caller, {})).status).toBe(403);
    expect(viewOnly.localVmPayload).not.toHaveBeenCalled();
    for (const level of ["chat", "edit"] as const) {
      expect((await vmFixture("per-bot", false, level).call("GET", "/api/bots/bot-1/local-computer", caller)).status, level).toBe(200);
    }
  });
});
