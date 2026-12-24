import { createAdminClient } from "../../packages/mausbot-sdk/src/index.ts";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const boatMock = vi.hoisted(() => ({
  MAX_REMOTE_COMMAND_LENGTH: 100,
  boatStatus: vi.fn(async () => ({ configured: true, box: { boxId: "bx_1", state: "running" } })),
  provisionBoat: vi.fn(async () => ({ boxId: "bx_1", state: "ready", reused: false, joinUrl: "private" })),
  joinBoat: vi.fn(async () => ({ joinUrl: "https://box.example/join" })),
  joinReadyBoat: vi.fn(async () => ({ joinUrl: "https://box.example/ready" })),
  sleepBoat: vi.fn(async () => ({ ok: true })),
  execOnBoat: vi.fn(async (_cfg: unknown, _id: string, command: string) => ({ stdout: command, exitCode: 0 })),
  screenshotBoat: vi.fn(async () => ({ image: "png-bytes" })),
}));

const vpsMock = vi.hoisted(() => ({
  vpsComputerStatus: vi.fn(async () => ({ daemonUp: true, container: "running", desktopReady: true, ready: true })),
  vpsComputerAction: vi.fn(async () => ({ container: "running" })),
  vpsComputerJoin: vi.fn(async () => ({ joinUrl: "http://127.0.0.1:6080/vnc.html" })),
  vpsComputerScreenshot: vi.fn(async () => ({ image: "vps-png" })),
  closeVpsDesktopTunnel: vi.fn(() => ({ closed: true })),
}));

const resetMock = vi.hoisted(() => ({
  resetBotCloudComputer: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../boat.ts", () => boatMock);
vi.mock("../vps-computer.ts", () => vpsMock);
vi.mock("../host/cloud-computer-reset.ts", () => resetMock);

import { CLOUD_COMPUTER_BUSY_ERROR } from "../../shared/computer-contention.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import type { TeamComputerRecord } from "../team-computers.ts";
import { createBotCloudComputerRoutes, type BotCloudComputerRouteDeps } from "./bot-cloud-computer.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  boatMock.boatStatus.mockResolvedValue({ configured: true, box: { boxId: "bx_1", state: "running" } });
  boatMock.provisionBoat.mockResolvedValue({ boxId: "bx_1", state: "ready", reused: false, joinUrl: "private" });
  boatMock.joinBoat.mockResolvedValue({ joinUrl: "https://box.example/join" });
  boatMock.joinReadyBoat.mockResolvedValue({ joinUrl: "https://box.example/ready" });
  boatMock.sleepBoat.mockResolvedValue({ ok: true });
  boatMock.execOnBoat.mockImplementation(async (_cfg, _id, command) => ({ stdout: command, exitCode: 0 }));
  boatMock.screenshotBoat.mockResolvedValue({ image: "png-bytes" });
  vpsMock.vpsComputerStatus.mockResolvedValue({ daemonUp: true, container: "running", desktopReady: true, ready: true });
  vpsMock.vpsComputerAction.mockResolvedValue({ container: "running" });
  vpsMock.vpsComputerJoin.mockResolvedValue({ joinUrl: "http://127.0.0.1:6080/vnc.html" });
  vpsMock.vpsComputerScreenshot.mockResolvedValue({ image: "vps-png" });
  vpsMock.closeVpsDesktopTunnel.mockReturnValue({ closed: true });
  resetMock.resetBotCloudComputer.mockResolvedValue({ ok: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => {
    server.closeAllConnections?.();
    return new Promise((done) => server.close(done));
  }));
});

const LEASE_ID = "lease_1234567890abcdef";
const makeBot = (patch: Partial<BotRecord> = {}): BotRecord => ({
  id: "bot-1",
  name: "Ada",
  threadId: "t-1",
  computer: "cloud",
  cloudBackend: "box",
  ...patch,
}) as BotRecord;

async function serve(
  overrides: Partial<BotCloudComputerRouteDeps> = {},
  options: { auth?: RequestAuth } = {},
) {
  const bots = new Map<string, BotRecord>([
    ["bot-1", makeBot()],
    ["bot-vps", makeBot({ id: "bot-vps", name: "VpsBot", cloudBackend: "vps" })],
    ["bot-auto", makeBot({ id: "bot-auto", name: "AutoBot", computer: undefined })],
  ]);
  const calls: string[] = [];
  const routes = [createBotCloudComputerRoutes({
    store: {
      bot: (id) => bots.get(id) ?? null,
      projectBotForTask: (botId, threadId) => (threadId === "t-1" ? (bots.get(botId) ?? null) : null),
    },
    cfg: { vpsServers: [{ sshAlias: "vps-1", name: "Box" }] } as never,
    sessions: { isLive: () => true },
    cloudHome: false,
    controlLeaseIdSchema: z.string().min(16).max(120).regex(/^[A-Za-z0-9_-]+$/),
    boatLifecycleBusyBots: new Set(),
    computerProviderConfigTransitions: new Set(),
    providerTransitionMessage: (provider) => `${provider} config changing`,
    botHasActiveTurn: () => false,
    computerPreviewBot: (botId, url) => {
      const bot = bots.get(botId) ?? null;
      if (!bot) return null;
      const threadId = url.searchParams.get("threadId");
      return threadId ? { ...bot, threadId } : bot;
    },
    computerPreviewSurface: async () => "cloud",
    inheritedTeamComputer: () => undefined,
    botComputerControlKey: (bot) => bot.id,
    levelOf: () => "edit",
    placeForTurn: (bot) => bot.computer,
    hidesTarget: () => false,
    sharedVm: {
      shown: ((snapshot, _botId, hides) => {
        if (snapshot.help && hides(snapshot.help.threadId)) return { ...snapshot, helpReason: null };
        return snapshot;
      }) as BotCloudComputerRouteDeps["sharedVm"]["shown"],
      botSnapshot: () => ({ held: false, helpReason: null, heldSinceMs: null }),
      release: (_bot, _threadId, lease) => {
        calls.push(`release:${lease}`);
        return { released: true, snapshot: { held: false, helpReason: null, heldSinceMs: null } };
      },
      check: (_bot, _threadId, lease) => {
        calls.push(`check:${lease}`);
        return { held: true, helpReason: null, heldSinceMs: 100, owned: true };
      },
      holdKey: (bot) => bot.id,
      takeRefusal: () => null,
      armed: () => false,
      computerKind: () => "vm",
    },
    computerControl: {
      snapshot: () => ({ held: false, helpReason: null, heldSinceMs: null }),
      release: (key) => ({ held: false, helpReason: null, heldSinceMs: null, releasedKey: key } as never),
      take: () => ({ held: true, helpReason: null, heldSinceMs: 123 }),
      acquireLease: () => ({ owned: true, acquired: true, snapshot: { held: true, helpReason: null, heldSinceMs: 123 } }),
      releaseLease: () => ({ released: true, snapshot: { held: false, helpReason: null, heldSinceMs: null } }),
      beat: () => true,
    },
    desktopViewerCloseForOwner: (sessionId, botId) => {
      calls.push(`viewerClose:${sessionId}:${botId}`);
      return 1;
    },
    cloudComputerPower: {
      used: (owner) => calls.push(`used:${owner}`),
      renew: (owner) => calls.push(`renew:${owner}`),
    },
    computerPreviews: {
      capture: async (_computer, shoot) => shoot(),
    },
    claimTeamComputerLifecycle: (team) => {
      calls.push(`claimTeam:${team.id}`);
      return () => calls.push(`releaseTeam:${team.id}`);
    },
    claimBotComputerLifecycle: (botId) => {
      calls.push(`claim:${botId}`);
      return () => calls.push(`release:${botId}`);
    },
    managedBoatOwners: () => [],
    claimManagedBoatMutation: () => () => {},
    vpsJoinRequests: new Map(),
    vpsIdles: new Map([["bot-vps", { touch: () => calls.push("touchIdle") }]]),
    activeVpsThreads: new Set(),
    touchVpsIdle: (bot) => calls.push(`touchVps:${bot.id}`),
    cancelVpsIdle: (botId) => { calls.push(`cancelVps:${botId}`); return 1; },
    ...overrides,
  })];

  const auth: RequestAuth = options.auth ?? { kind: "loopback", scopes: ["admin"] };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { passed: true });
    } catch (error) {
      if (!res.headersSent) json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bots`, calls };
}

const post = (url: string, body: unknown = {}, contentType = "application/json") =>
  fetch(url, { method: "POST", headers: { "content-type": contentType }, body: JSON.stringify(body) });

describe("bot cloud computer routes", () => {
  it("runs an approved fixed Boat job through the SDK without forwarding user commands or desktop links", async () => {
    const { base } = await serve();
    const { computers } = createAdminClient({ endpoint: new URL(base).origin, local: true });
    expect(await computers.provisionBoat("bot-1")).toEqual({ boxId: "bx_1", state: "ready", reused: false });
    const action = computers.boatAction({ botId: "bot-1", command: "run-report", authorize: async () => true });
    expect(await action.execute({
      subject: "rep", resource: "case", tenant: "north", installation: "install", step: 0, runId: "run",
      action: { name: "report", version: "v1", input: { command: "ignored" } },
      idempotencyKey: "run:0", signal: AbortSignal.timeout(5000),
    })).toEqual({ outcome: "completed", receipt: "boat:run:0" });
    expect(boatMock.execOnBoat).toHaveBeenCalledWith(expect.anything(), "bot-1", "run-report");
    await computers.sleep("bot-1");
  });

  it("passes unrelated paths to later handlers", async () => {
    const { base } = await serve();
    expect(await (await fetch(`${base}/bot-1/computer/recovery`)).json()).toEqual({ passed: true });
    expect(await (await fetch(`${base}/bot-1/local-computer`)).json()).toEqual({ passed: true });
  });

  it("reports cloud, VPS, team-computer, and non-cloud surface status on GET /computer", async () => {
    const team: TeamComputerRecord = { id: "team-1", name: "Team Box" } as TeamComputerRecord;
    const { base } = await serve({
      inheritedTeamComputer: (bot) => (bot.id === "bot-1" ? team : undefined),
    });
    expect((await fetch(`${base}/nobody/computer`)).status).toBe(404);
    expect(await (await fetch(`${base}/bot-1/computer`)).json()).toMatchObject({
      surface: "cloud",
      backend: "box",
      teamComputer: { id: "team-1", name: "Team Box" },
      configured: true,
    });
    expect(await (await fetch(`${base}/bot-vps/computer`)).json()).toMatchObject({
      surface: "cloud",
      backend: "vps",
      ready: true,
    });

    const localSurface = await serve({ computerPreviewSurface: async () => "vm" });
    expect(await (await fetch(`${localSurface.base}/bot-1/computer?threadId=t-1`)).json()).toEqual({
      surface: "vm",
      configured: false,
      backend: "box",
    });
  });

  it("handles GET/POST/invalid methods and lease checks on /computer/control", async () => {
    const { base, calls } = await serve({
      hidesTarget: (_auth, threadId) => threadId === "secret-thread",
      sharedVm: {
        shown: ((snapshot, _botId, hides) => {
          const { help: _help, ...rest } = snapshot;
          if (hides("secret-thread")) return { ...rest, helpReason: null };
          return snapshot;
        }) as BotCloudComputerRouteDeps["sharedVm"]["shown"],
        botSnapshot: () => ({ held: false, helpReason: "sign-in", help: { threadId: "secret-thread" } as never, heldSinceMs: null }),
        release: (_bot, _threadId, lease) => ({ released: true, snapshot: { held: false, helpReason: null, heldSinceMs: null, lease } as never }),
        check: (_bot, _threadId, lease) => ({ held: true, helpReason: null, heldSinceMs: 1, owned: true, lease } as never),
        holdKey: (bot) => bot.id,
        takeRefusal: () => null,
        armed: (_auth, _bot, _threadId, _key, target) => target === "local:shared",
        computerKind: () => "vm",
      },
    });
    expect(await (await fetch(`${base}/bot-1/computer/control`)).json()).toEqual({ held: false, helpReason: null, heldSinceMs: null });
    expect((await fetch(`${base}/bot-1/computer/control`, { method: "DELETE" })).status).toBe(405);
    expect((await post(`${base}/bot-1/computer/control`, { action: "take" }, "text/plain")).status).toBe(415);
    expect((await post(`${base}/bot-1/computer/control`, { action: "invalid" })).status).toBe(400);
    expect((await post(`${base}/bot-1/computer/control`, { action: "take", controlLeaseId: "bad" })).status).toBe(400);
    expect((await post(`${base}/bot-1/computer/control`, { action: "take", target: "../bad" })).status).toBe(400);
    expect((await post(`${base}/bot-1/computer/control`, { action: "take", target: "local:shared" })).status).toBe(400);
    expect((await post(`${base}/bot-1/computer/control?threadId=gone`, { action: "take" })).status).toBe(404);
    expect((await post(`${base}/bot-1/computer/control?threadId=gone`, { action: "release", controlLeaseId: LEASE_ID })).status).toBe(200);
    expect(calls).toContain("renew:bot-1");
    expect(await (await post(`${base}/bot-1/computer/control`, { action: "check", controlLeaseId: LEASE_ID })).json()).toMatchObject({ owned: true });

    const busy = await serve({ boatLifecycleBusyBots: new Set(["bot-1"]) });
    expect((await post(`${busy.base}/bot-1/computer/control`, { action: "take" })).status).toBe(409);
  });

  it("closes desktop viewers and VPS tunnels on /computer/viewer-close", async () => {
    const sessionAuth = { kind: "session", session: { id: "sess-1" }, scopes: ["admin"], via: "cookie" } as unknown as RequestAuth;
    const { base, calls } = await serve({}, { auth: sessionAuth });
    expect((await post(`${base}/nobody/computer/viewer-close`)).status).toBe(404);
    expect((await post(`${base}/bot-1/computer/viewer-close`, {}, "text/plain")).status).toBe(415);
    expect(await (await post(`${base}/bot-1/computer/viewer-close`)).json()).toEqual({ closed: true });
    expect(calls).toContain("viewerClose:sess-1:bot-1");
    expect(await (await post(`${base}/bot-vps/computer/viewer-close`)).json()).toEqual({ closed: true });
    expect(vpsMock.closeVpsDesktopTunnel).toHaveBeenCalledWith("bot-vps");
  });

  it("enforces guards and executes box, team, and VPS actions on /computer/<action>", async () => {
    const sessionAuth = { kind: "session", session: { id: "sess-1" }, scopes: ["admin"], via: "cookie" } as unknown as RequestAuth;
    const { base, calls } = await serve({}, { auth: sessionAuth });

    expect((await post(`${base}/nobody/computer/provision`)).status).toBe(404);
    expect((await post(`${base}/bot-1/computer/provision`, {}, "text/plain")).status).toBe(415);

    const wrongSurface = await serve({ computerPreviewSurface: async () => "local" });
    expect((await post(`${wrongSurface.base}/bot-1/computer/join?threadId=t-1`)).status).toBe(409);

    const transitioning = await serve({ computerProviderConfigTransitions: new Set(["box"]) });
    expect((await post(`${transitioning.base}/bot-1/computer/provision`)).status).toBe(409);

    const busy = await serve({ botHasActiveTurn: () => true });
    const busyRes = await post(`${busy.base}/bot-1/computer/sleep`);
    expect(busyRes.status).toBe(409);
    expect(await busyRes.json()).toEqual({ error: CLOUD_COMPUTER_BUSY_ERROR });

    const longExec = await post(`${base}/bot-1/computer/exec`, { command: "x".repeat(boatMock.MAX_REMOTE_COMMAND_LENGTH + 1) });
    expect(longExec.status).toBe(400);

    expect((await post(`${base}/bot-auto/computer/provision`)).status).toBe(409);
    expect((await post(`${base}/bot-1/computer/remove`)).status).toBe(202);

    const shot = await post(`${base}/bot-1/computer/screenshot`);
    expect(shot.status).toBe(200);
    expect(shot.headers.get("cache-control")).toBe("private, no-store");
    expect(calls).toContain("used:bot-1");

    expect(await (await post(`${base}/bot-vps/computer/join`)).json()).toEqual({
      joinUrl: "/desktop-viewer#target=vps%2Fbot-vps&threadId=t-1",
    });
    expect(calls).toContain("touchVps:bot-vps");

    vpsMock.vpsComputerAction.mockResolvedValueOnce({ container: "stopped" });
    expect(await (await post(`${base}/bot-vps/computer/sleep`)).json()).toEqual({ container: "stopped" });
    expect(calls).toContain("cancelVps:bot-vps");

    const shared = await serve({
      inheritedTeamComputer: () => ({ id: "team-1", name: "Team Box" } as TeamComputerRecord),
    });
    expect((await post(`${shared.base}/bot-1/computer/provision`)).status).toBe(409);
    expect((await post(`${shared.base}/bot-1/computer/join`)).status).toBe(409);
  });

  it("queues a second VPS join until the first fails and releases the lifecycle lane", async () => {
    const busy = new Set<string>();
    const lifecycleEvents: string[] = [];
    let rejectFirst!: (reason: Error) => void;
    let firstStarted!: () => void;
    const firstEntered = new Promise<void>((resolve) => { firstStarted = resolve; });
    vpsMock.vpsComputerJoin
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectFirst = reject;
        firstStarted();
      }))
      .mockResolvedValueOnce({ joinUrl: "http://127.0.0.1:6080/second" });

    const { base } = await serve({
      boatLifecycleBusyBots: busy,
      claimBotComputerLifecycle: (botId) => {
        if (busy.has(botId)) throw new Error(`lifecycle already busy for ${botId}`);
        busy.add(botId);
        lifecycleEvents.push(`claim:${botId}`);
        return () => {
          busy.delete(botId);
          lifecycleEvents.push(`release:${botId}`);
        };
      },
    }, { auth: { kind: "loopback", scopes: ["admin"] } });

    const firstReq = post(`${base}/bot-vps/computer/join`);
    await firstEntered;

    let secondSettled = false;
    const secondReq = post(`${base}/bot-vps/computer/join`).then((res) => { secondSettled = true; return res; });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(secondSettled).toBe(false);
    expect(vpsMock.vpsComputerJoin).toHaveBeenCalledTimes(1);

    rejectFirst(new Error("join failed"));
    const [firstRes, secondRes] = await Promise.all([firstReq, secondReq]);
    expect(firstRes.status).toBe(500);
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({ joinUrl: "http://127.0.0.1:6080/second" });
    expect(lifecycleEvents).toEqual([
      "claim:bot-vps",
      "release:bot-vps",
      "claim:bot-vps",
      "release:bot-vps",
    ]);
  });

  it("enforces session liveness and per-bot Local VM member guards on /computer/control and /viewer-close", async () => {
    const memberAuth = {
      kind: "session",
      session: { id: "sess-member", email: "member@example.com" },
      scopes: [],
      via: "cookie",
    } as unknown as RequestAuth;
    const perBotCfg = { localVm: { mode: "per-bot" }, vpsServers: [] } as never;

    const expired = await serve({ sessions: { isLive: () => false } }, { auth: memberAuth });
    expect((await fetch(`${expired.base}/bot-1/computer/control`)).status).toBe(401);

    const sharedMode = await serve({}, { auth: memberAuth });
    expect((await fetch(`${sharedMode.base}/bot-1/computer/control`)).status).toBe(403);
    expect((await post(`${sharedMode.base}/bot-1/computer/viewer-close`)).status).toBe(403);

    const releaseLease = vi.fn(() => ({ released: true, snapshot: { held: false, helpReason: null, heldSinceMs: null } }));
    const beat = vi.fn(() => true);
    const memberSrv = await serve({
      cfg: perBotCfg,
      placeForTurn: () => "vm",
      computerControl: {
        snapshot: () => ({ held: false, helpReason: null, heldSinceMs: null }),
        release: (key) => ({ held: false, helpReason: null, heldSinceMs: null, releasedKey: key } as never),
        take: () => ({ held: true, helpReason: null, heldSinceMs: 123 }),
        acquireLease: () => ({ owned: true, acquired: true, snapshot: { held: true, helpReason: null, heldSinceMs: 123 } }),
        releaseLease,
        beat,
      },
    }, { auth: memberAuth });

    expect((await post(`${memberSrv.base}/bot-1/computer/control`, { action: "take", target: "local/shared" })).status).toBe(403);
    expect((await post(`${memberSrv.base}/bot-1/computer/control`, { action: "check", controlLeaseId: LEASE_ID })).status).toBe(200);
    expect(beat).toHaveBeenCalledWith("bot-1", LEASE_ID);
    expect((await post(`${memberSrv.base}/bot-1/computer/control`, { action: "release", controlLeaseId: LEASE_ID })).status).toBe(200);
    expect(releaseLease).toHaveBeenCalledWith("bot-1", LEASE_ID);
    expect((await post(`${memberSrv.base}/bot-1/computer/viewer-close`)).status).toBe(200);
    expect(memberSrv.calls).toContain("viewerClose:sess-member:bot-1");
    expect(vpsMock.closeVpsDesktopTunnel).not.toHaveBeenCalled();

    const crossKey = await serve({
      cfg: perBotCfg,
      placeForTurn: () => "vm",
      sharedVm: {
        shown: ((s) => s) as BotCloudComputerRouteDeps["sharedVm"]["shown"],
        botSnapshot: () => ({ held: false, helpReason: null, heldSinceMs: null }),
        release: () => ({ released: true, snapshot: { held: false, helpReason: null, heldSinceMs: null } }),
        check: () => ({ held: true, helpReason: null, heldSinceMs: 1, owned: true }),
        holdKey: () => "other-bot",
        takeRefusal: () => null,
        armed: () => false,
        computerKind: () => "vm",
      },
    }, { auth: memberAuth });
    expect((await post(`${crossKey.base}/bot-1/computer/control`, { action: "take" })).status).toBe(403);
  });
});
