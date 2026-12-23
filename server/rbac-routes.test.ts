import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppPayload } from "../shared/app.ts";
import type { NotificationLogEntry } from "../shared/notification.ts";
import type { Workflow } from "../shared/skill-burger/format.ts";
import { createBotLink, type BotLink } from "./bot-link/link.ts";
import { linkedId, peerKey } from "./bot-link/protocol.ts";
import { VisibleSet } from "./bot-visibility.ts";
import {
  cancelChannelMessage,
  channelQueueItem,
  drainChannelMessages,
  queueChannelMessage,
  queuedChannelMessage,
  queuedChannelSends,
  type ChannelQueueItem,
} from "./channel-queue.ts";
import { createChatApps } from "./chat-apps.ts";
import { createChatAppsMcp, type ChatAppsMcp, type ChatAppsMcpStore } from "./chat-apps-mcp.ts";
import { createConnectorGate } from "./connector-gate.ts";
import { DATA_DIR, type AppConfig } from "./config.ts";
import type { McpServerSpec, ModelSelection } from "./contracts.ts";
import { createCoordinator, type CoordinateBotsCall, type Coordinator, type CoordinatorHost, type HandoffView } from "./coordinator.ts";
import {
  createCrossDepartmentGroup,
  ensureDepartmentDefaultGroup,
  ensureTeamDefaultGroup,
} from "./default-groups.ts";
import { createBurstHost } from "./host/burst-host.ts";
import { createMcpChat } from "./host/mcp-chat.ts";
import { createRemoteHandoff, remoteBotId } from "./host/remote-teammate-handoff.ts";
import { createMcpSkills, SKILLS_EXTENSION } from "./mcp-skills.ts";
import type { RemoteTeammate } from "./remote-teammates.ts";
import type { RequestAuth } from "./request-auth.ts";
import { RoutineRequestService } from "./routine-requests.ts";
import { createBotMessageRoutes, type BotMessageRouteDeps } from "./routes/bot-messages.ts";
import { createBurstRoutes } from "./routes/burst.ts";
import { createChannelRoutes, type ChannelRouteDeps } from "./routes/channels.ts";
import { createChatAppRoutes } from "./routes/chat-apps.ts";
import { createGroupRoutes, type GroupRouteDeps } from "./routes/groups.ts";
import { createInternalMcpRoutes, otherBotsGiven, type InternalMcpDeps } from "./routes/internal-mcp.ts";
import { createInternalThreadRoutes } from "./routes/internal-threads.ts";
import {
  createNotificationRoutes,
  notificationListedFor,
  notificationVisible,
} from "./routes/notifications.ts";
import { createRoutineRoutes, type RoutineRouteDeps } from "./routes/routines.ts";
import { PASS, type RouteHandler } from "./routes/table.ts";
import { RoutineManager, type RoutineRun } from "./routines.ts";
import { SendSequencer } from "./send-idempotency.ts";
import type { Scope, SessionRecord } from "./sessions.ts";
import { createSkillBurgerRoutes } from "./skill-burger/routes.ts";
import { saveWorkflowSkill } from "./skill-burger/store.ts";
import {
  cancelSteeredMessage,
  isSteeredMessageQueued,
  queueSteeredMessage,
} from "./steer-queue.ts";
import { Store, type BotRecord, type Message, type TaskRecord } from "./store.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const SONNET: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => removeTempDir(dir));
  return dir;
}

function sessionAuth(role?: string, scopes: readonly Scope[] = role && role !== "admin" ? ["client"] : ["admin", "client"], id = "sess-1"): RequestAuth {
  const session: SessionRecord = {
    id,
    tokenHash: "0".repeat(64),
    label: `session-${role ?? "admin"}`,
    scopes: [...scopes],
    createdAt: 1,
    lastSeenAt: 1,
    expiresAt: Date.now() + 60_000,
    ...(role ? { role } : {}),
  };
  return { kind: "session", session, via: "bearer", scopes };
}

const adminLoopbackAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

async function invokeRoute(
  route: RouteHandler,
  input: {
    method: string;
    path: string;
    auth?: RequestAuth;
    body?: unknown;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; body: any }> {
  let status = 0;
  let captured: any = {};
  let responded = false;
  const res = {
    writableEnded: false,
    once: vi.fn(),
    off: vi.fn(),
    setHeader: vi.fn(),
  } as unknown as ServerResponse;
  const req = {
    headers: input.headers ?? {},
  } as unknown as IncomingMessage;
  const url = new URL(`http://127.0.0.1${input.path}`);
  const result = await route({
    req,
    res,
    url,
    path: url.pathname,
    method: input.method,
    auth: input.auth ?? adminLoopbackAuth,
    json: (_res, code, payload) => {
      responded = true;
      status = code;
      captured = payload;
    },
    readBody: async () => (input.body ?? {}) as Record<string, unknown>,
  });
  if (result === PASS && !responded) throw new Error(`Route returned PASS for ${input.method} ${input.path}`);
  return { status, body: captured };
}

// ============================================================================
// F-02: /api/bots/:id/queue/:queueId/steer cross-role refusal & queue restore
// ============================================================================
describe("F-02: /api/bots/:id/queue/:queueId/steer cross-role isolation", () => {
  function setupSteerRoute(activeRole: string | undefined) {
    const store = new Store(() => SONNET);
    const bot = store.createBot({ name: "ShopBot" });
    store.setTaskActivity(bot.id, bot.threadId, "working");
    const steerMock = vi.fn(async () => "steered" as const);
    const instance = {
      instanceId: "claude",
      driverKind: "claude",
      adapter: {
        capabilities: { queueing: true, steerImages: false },
        steer: steerMock,
        interruptTurn: vi.fn(async () => {}),
      },
    };
    const deps: Partial<BotMessageRouteDeps> = {
      store,
      registry: { get: () => instance as never },
      routines: () => null,
      handoffs: { current: () => undefined, steered: vi.fn() },
      liveTurn: () => "turn-1",
      activeRoleForThread: () => activeRole,
      phoneSecretSubmissions: { hasThread: () => false },
      directTurnDispatchClaims: { get: () => undefined },
      groupSpeakers: new Map(),
      desktopManaged: true,
      cloudHome: false,
      requestedTaskBot: (botId, rawThreadId) => store.projectBotForTask(botId, String(rawThreadId ?? bot.threadId))!,
      runningTurnInstance: () => instance as never,
      engineSteersImages: () => false,
      pendingComputerSelection: () => false,
      clearUnattended: vi.fn(),
      drainQueuedSends: vi.fn(),
    };
    return { store, bot, steerMock, route: createBotMessageRoutes(deps as BotMessageRouteDeps) };
  }

  it("refuses cross-role steer (403) when activeRoleForThread differs from caller role, restores queue, and never calls adapter.steer", async () => {
    const { bot, steerMock, route } = setupSteerRoute("admin");
    const queued = queueSteeredMessage(bot.id, bot.threadId, "Shop follow-up", { sessionRole: "shop" });
    cleanups.push(() => { cancelSteeredMessage(bot.id, queued.id, bot.threadId); });

    const res = await invokeRoute(route, {
      method: "POST",
      path: `/api/bots/${bot.id}/queue/${queued.id}/steer`,
      auth: sessionAuth("shop"),
      body: { threadId: bot.threadId },
    });

    expect(res).toEqual({
      status: 403,
      body: { error: "Cannot steer a turn running under a different role." },
    });
    expect(steerMock).not.toHaveBeenCalled();
    expect(isSteeredMessageQueued(bot.id, bot.threadId, queued.id)).toBe(true);
  });

  it("refuses steer (403) when queued item sessionRole differs from active turn/caller role and restores held items", async () => {
    const { bot, steerMock, route } = setupSteerRoute("admin");
    const shopQueued = queueSteeredMessage(bot.id, bot.threadId, "Queued by shop", { sessionRole: "shop" });
    const secondQueued = queueSteeredMessage(bot.id, bot.threadId, "Queued second", { sessionRole: "shop" });
    cleanups.push(() => {
      cancelSteeredMessage(bot.id, shopQueued.id, bot.threadId);
      cancelSteeredMessage(bot.id, secondQueued.id, bot.threadId);
    });

    const res = await invokeRoute(route, {
      method: "POST",
      path: `/api/bots/${bot.id}/queue/${shopQueued.id}/steer`,
      auth: sessionAuth("admin"),
      body: { threadId: bot.threadId },
    });

    expect(res).toEqual({
      status: 403,
      body: { error: "Cannot steer a turn running under a different role." },
    });
    expect(steerMock).not.toHaveBeenCalled();
    expect(isSteeredMessageQueued(bot.id, bot.threadId, shopQueued.id)).toBe(true);
    expect(isSteeredMessageQueued(bot.id, bot.threadId, secondQueued.id)).toBe(true);
  });

  it("allows steer when caller role, active turn role, and queued item sessionRole all match", async () => {
    const { bot, steerMock, route } = setupSteerRoute("shop");
    const queued = queueSteeredMessage(bot.id, bot.threadId, "Same-role steer", { sessionRole: "shop" });
    cleanups.push(() => { cancelSteeredMessage(bot.id, queued.id, bot.threadId); });

    const res = await invokeRoute(route, {
      method: "POST",
      path: `/api/bots/${bot.id}/queue/${queued.id}/steer`,
      auth: sessionAuth("shop"),
      body: { threadId: bot.threadId },
    });

    expect(res).toMatchObject({ status: 200, body: { ok: true, steered: true } });
    expect(steerMock).toHaveBeenCalledOnce();
    expect(isSteeredMessageQueued(bot.id, bot.threadId, queued.id)).toBe(false);
  });
});

// ============================================================================
// F-23: /api/bots/:id/interrupt refuses hidden group without leaking name
// ============================================================================
describe("F-23: /api/bots/:id/interrupt hidden-group refusal", () => {
  it("returns 403 without interrupting or leaking busyGroup.group.name when bot is busy in a hidden group", async () => {
    const store = new Store(() => SONNET);
    const bot = store.createBot({ name: "SharedBot" });
    const secretBot = store.createBot({ name: "ExecutiveBot" });
    const hiddenGroup = store.createGroup("Secret Executive Boardroom", [bot.id, secretBot.id]);

    const interruptTurn = vi.fn(async () => {});
    const cancelGroupTurnOperations = vi.fn();
    const revokeInternalCapabilitiesForThread = vi.fn();
    const closeOpenApprovals = vi.fn();
    const stopThreadForPerson = vi.fn(async () => {});

    const deps: Partial<BotMessageRouteDeps> = {
      store,
      registry: { get: () => ({ instanceId: "claude", driverKind: "claude", adapter: { interruptTurn } }) as never },
      routines: () => ({ activeBotRunForBot: () => null, cancelRun: vi.fn() }) as never,
      handoffs: { current: () => undefined, steered: vi.fn() },
      liveTurn: () => "turn-room-1",
      visibleFor: (auth) => {
        const role = auth.kind === "session" ? auth.session.role : undefined;
        return new VisibleSet(
          store.bots,
          store.groups,
          role === "shop" ? { kind: "member", role: "shop", allowedBotIds: [bot.id] } : { kind: "all" },
        );
      },
      phoneSecretSubmissions: { hasThread: () => false },
      directTurnDispatchClaims: { get: () => undefined },
      groupSpeakers: new Map(),
      desktopManaged: true,
      cloudHome: false,
      botForThread: () => bot,
      activeGroupTurnForBot: () => ({ group: hiddenGroup, threadId: hiddenGroup.threadId }),
      cancelGroupTurnOperations,
      revokeInternalCapabilitiesForThread,
      closeOpenApprovals,
      stopThreadForPerson,
      messageSender: () => undefined,
    };
    const route = createBotMessageRoutes(deps as BotMessageRouteDeps);

    // Both without threadId and with a mismatched non-bot threadId (which otherwise would return 409 naming the room)
    for (const body of [{}, { threadId: "other-thread-id" }]) {
      const res = await invokeRoute(route, {
        method: "POST",
        path: `/api/bots/${bot.id}/interrupt`,
        auth: sessionAuth("shop"),
        body,
      });

      expect(res).toEqual({ status: 403, body: { error: "cannot interrupt this turn" } });
      expect(JSON.stringify(res)).not.toContain("Secret Executive Boardroom");
      expect(JSON.stringify(res)).not.toContain(hiddenGroup.id);
    }
    expect(interruptTurn).not.toHaveBeenCalled();
    expect(cancelGroupTurnOperations).not.toHaveBeenCalled();
    expect(revokeInternalCapabilitiesForThread).not.toHaveBeenCalled();
    expect(closeOpenApprovals).not.toHaveBeenCalled();
    expect(stopThreadForPerson).not.toHaveBeenCalled();
  });
});

// ============================================================================
// F-06: channel-queue.ts + routes/channels.ts cross-role coalescing & role forwarding
// ============================================================================
describe("F-06: channel-queue & routes/channels sessionRole isolation", () => {
  it("does not coalesce cross-role room messages in channel-queue and passes sessionRole to drainChannelMessages", async () => {
    const groupId = "grp-f06-coalesce";
    const threadId = "thr-f06-coalesce";
    const q1 = queueChannelMessage(groupId, threadId, "Shop msg 1", { sessionRole: "shop" });
    const q2 = queueChannelMessage(groupId, threadId, "Shop msg 2", { sessionRole: "shop" });
    const q3 = queueChannelMessage(groupId, threadId, "Finance msg", { sessionRole: "finance" });
    const q4 = queueChannelMessage(groupId, threadId, "Admin msg");
    cleanups.push(() => {
      cancelChannelMessage(groupId, q1.id);
      cancelChannelMessage(groupId, q2.id);
      cancelChannelMessage(groupId, q3.id);
      cancelChannelMessage(groupId, q4.id);
    });

    const batches: Array<{ items: ChannelQueueItem[]; sessionRole?: string }> = [];
    // Drain 1: only the two "shop" messages coalesce together.
    drainChannelMessages(() => false, (input) => {
      batches.push({ items: input.items, sessionRole: input.sessionRole });
    });
    expect(batches).toHaveLength(1);
    expect(batches[0]!.sessionRole).toBe("shop");
    expect(batches[0]!.items.map((i) => i.text)).toEqual(["Shop msg 1", "Shop msg 2"]);
    expect(queuedChannelSends(threadId)).toBe(2);

    // Drain 2: the "finance" message drains separately with sessionRole="finance".
    drainChannelMessages(() => false, (input) => {
      batches.push({ items: input.items, sessionRole: input.sessionRole });
    });
    expect(batches).toHaveLength(2);
    expect(batches[1]!.sessionRole).toBe("finance");
    expect(batches[1]!.items.map((i) => i.text)).toEqual(["Finance msg"]);
    expect(queuedChannelSends(threadId)).toBe(1);

    // Drain 3: the unrestricted/admin message drains with sessionRole=undefined.
    drainChannelMessages(() => false, (input) => {
      batches.push({ items: input.items, sessionRole: input.sessionRole });
    });
    expect(batches).toHaveLength(3);
    expect(batches[2]!.sessionRole).toBeUndefined();
    expect(batches[2]!.items.map((i) => i.text)).toEqual(["Admin msg"]);
    expect(queuedChannelSends(threadId)).toBe(0);
  });

  it("POST /api/groups/:id/messages forwards sessionRole to startGroupTurn when idle and to queueChannelMessage when busy", async () => {
    const store = new Store(() => SONNET);
    const bot = store.createBot({ name: "RoomBot" });
    const group = store.createGroup("Shop Room", [bot.id]);
    let working = false;
    const startGroupTurn = vi.fn(
      (
        _groupId: string,
        text: string,
        _replyTo: Message | undefined,
        sendId: string | undefined,
        _mode: "chat" | "goal",
        _queueId: undefined,
        _opts: { sessionRole?: string },
      ): Message => store.appendMessage(group.threadId, { role: "user", kind: "text", text, sendId }),
    );
    const deps: Partial<ChannelRouteDeps> = {
      store,
      cfg: { budgets: {} } as Pick<AppConfig, "budgets">,
      userName: () => ({ label: "Person" } as never),
      desktopManaged: true,
      routines: () => null,
      broadcast: vi.fn(),
      notificationListed: notificationListedFor(),
      actorKey: (auth) => auth.session.id,
      threadStarters: { set: vi.fn() },
      phoneSecretSubmissions: { hasGroup: () => false, hasThread: () => false },
      sendSequencer: new SendSequencer(),
      roomMemberContexts: { request: () => false },
      skillReview: { dropThread: vi.fn() },
      groupSpeakers: new Map(),
      groupTurnOperations: new Map(),
      lastReply: new Map(),
      cloudThreadRefusal: () => null,
      messageSender: () => ({ id: "u-shop", name: "ShopUser" }),
      usageTriggerFor: () => ({ kind: "user" }),
      publicGroupState: (g) => g as never,
      groupWithThread: (g) => g as never,
      updateChannel: () => group,
      groupIsWorking: () => working,
      groupThreadIsWorking: () => working,
      readCursor: () => ({}),
      pageSize: () => undefined,
      messagePage: () => ({ messages: [], activeLeafId: null }),
      resolveReplyTarget: () => undefined,
      runningTurnInstance: () => null,
      engineSteersImages: () => false,
      startGroupTurn,
      applyRoomHoldsFromMessage: vi.fn(),
      cancelGroupTurnOperations: vi.fn(),
      speakerOnHandedWork: () => false,
      drainQueuedChannelSends: vi.fn(),
      clearTurnDigestState: vi.fn(),
      closeOpenApprovals: vi.fn(),
      revokeInternalCapabilitiesForThread: vi.fn(),
      stagedSkillCleanupsForThread: () => [],
      rejectDeletedThreadSkillStages: vi.fn(),
    };
    const route = createChannelRoutes(deps as ChannelRouteDeps);

    // 1. Idle room -> startGroupTurn receives sessionRole: "shop"
    const res1 = await invokeRoute(route, {
      method: "POST",
      path: `/api/groups/${group.id}/messages`,
      auth: sessionAuth("shop"),
      body: { text: "Hello idle room", sendId: "send-room-idle-0001" },
    });
    expect(res1).toMatchObject({ status: 202, body: { ok: true, threadId: group.threadId } });
    expect(startGroupTurn).toHaveBeenCalledOnce();
    expect(startGroupTurn.mock.calls[0]![6]).toMatchObject({ sessionRole: "shop" });

    // 2. Busy room -> queueChannelMessage stores sessionRole: "shop"
    working = true;
    const res2 = await invokeRoute(route, {
      method: "POST",
      path: `/api/groups/${group.id}/messages`,
      auth: sessionAuth("shop"),
      body: { text: "Queued while working", sendId: "send-room-busy-0002" },
    });
    expect(res2).toMatchObject({ status: 202, body: { ok: true, queued: true, threadId: group.threadId } });
    const queueId = res2.body.queueId as string;
    cleanups.push(() => { cancelChannelMessage(group.id, queueId); });

    const queuedItem = queuedChannelMessage(group.id, group.threadId, "send-room-busy-0002");
    expect(queuedItem?.sessionRole).toBe("shop");
    expect(channelQueueItem(group.id, queueId)?.item.sessionRole).toBe("shop");
  });
});

// ============================================================================
// F-09: coordinator.ts persists sessionRole across restarts & delivers to host
// ============================================================================
describe("F-09: coordinator sessionRole persistence across restarts", () => {
  function makeHost() {
    const observedValidate: Array<{ nodeRole?: string; parentRole?: string }> = [];
    const observedBusy: Array<string | undefined> = [];
    const observedRun: Array<string | undefined> = [];
    const observedNames: Array<{ nodeRole?: string; parentRole?: string }> = [];
    const observedReport: Array<{ childRole?: string; parentRole?: string }> = [];
    const observedLevelOf: Array<string | undefined> = [];

    const host: CoordinatorHost = {
      validate: vi.fn((node: HandoffView, parent?: HandoffView) => {
        observedValidate.push({ nodeRole: node.sessionRole, parentRole: parent?.sessionRole });
        return undefined;
      }),
      busy: vi.fn((node: HandoffView) => {
        observedBusy.push(node.sessionRole);
        return false;
      }),
      run: vi.fn(async (node: HandoffView) => {
        observedRun.push(node.sessionRole);
        return { ok: true, text: `done:${node.sessionRole ?? "none"}` };
      }),
      report: vi.fn((child: HandoffView, parent?: HandoffView) => {
        observedReport.push({ childRole: child.sessionRole, parentRole: parent?.sessionRole });
      }),
      changed: vi.fn(),
      names: vi.fn((node: HandoffView, parent?: HandoffView) => {
        observedNames.push({ nodeRole: node.sessionRole, parentRole: parent?.sessionRole });
        return { requester: "Chief", assignee: node.botId };
      }),
      park: vi.fn(),
      levelOf: vi.fn((_target, source?: HandoffView) => {
        observedLevelOf.push(source?.sessionRole);
        return { level: "ask" as const };
      }),
      chiefOf: vi.fn(() => false),
    };
    return { host, observedValidate, observedBusy, observedRun, observedNames, observedReport, observedLevelOf };
  }

  it("persists sessionRole on root + child in coordinator-roles.json across restarts and passes it to CoordinatorHost callbacks", async () => {
    const dir = makeTempDir("rbac-coord-");
    const h1 = makeHost();
    const c1 = createCoordinator({ dataDir: dir, host: h1.host, log: () => {} });

    const rootAddress = { botId: "bot-shop", threadId: "thr-shop" };
    const root = c1.beginTurn({
      id: "gen-shop-1",
      address: rootAddress,
      brief: "Check inventory",
      level: "ask",
      origin: { kind: "user", request: "Check inventory" },
      sessionRole: "shop",
    });
    expect(root.sessionRole).toBe("shop");

    const { node: child } = c1.enqueue(
      rootAddress,
      "gen-shop-1",
      undefined,
      { botId: "bot-warehouse", threadId: "thr-warehouse" },
      "Count boxes",
    );
    expect(child.sessionRole).toBe("shop");

    const rolesFile = join(dir, "coordinator-roles.json");
    expect(existsSync(rolesFile)).toBe(true);
    const saved = JSON.parse(readFileSync(rolesFile, "utf8")) as { version: number; roles: Record<string, string> };
    expect(saved.version).toBe(1);
    expect(saved.roles["gen-shop-1"]).toBe("shop");
    expect(saved.roles[child.id]).toBe("shop");

    c1.close();

    // Restart coordinator with the same dataDir and fresh host.
    const h2 = makeHost();
    const c2 = createCoordinator({ dataDir: dir, host: h2.host, log: () => {} });
    cleanups.push(() => c2.close());

    expect(c2.node("gen-shop-1")?.sessionRole).toBe("shop");
    expect(c2.node(child.id)?.sessionRole).toBe("shop");

    c2.tick();
    await vi.waitFor(() => {
      expect(h2.observedRun).toContain("shop");
      expect(h2.observedReport.some((entry) => entry.childRole === "shop" && entry.parentRole === "shop")).toBe(true);
    });

    expect(h2.observedValidate.some((entry) => entry.nodeRole === "shop" && entry.parentRole === "shop")).toBe(true);
    expect(h2.observedBusy).toContain("shop");
    expect(h2.observedNames.some((entry) => entry.nodeRole === "shop")).toBe(true);
    expect(h2.observedReport.some((entry) => entry.childRole === "shop" && entry.parentRole === "shop")).toBe(true);
  });
});

// ============================================================================
// F-11: routes/groups.ts + default-groups.ts hidden bot/group refusal & filtering
// ============================================================================
describe("F-11: /api/groups/default & /api/groups/cross-department RBAC boundaries", () => {
  function setupGroupsRoute() {
    const store = new Store(() => SONNET);
    const salesVisible = store.createBot({ name: "SalesPublic", section: "Sales" });
    const salesHidden = store.createBot({ name: "SalesSecret", section: "Sales" });
    const supportVisible = store.createBot({ name: "SupportPublic", section: "Support" });
    const supportHidden = store.createBot({ name: "SupportSecret", section: "Support" });

    const visibleFor = (auth: RequestAuth): VisibleSet => {
      const role = auth.kind === "session" ? auth.session.role : undefined;
      if (role === "shop") {
        return new VisibleSet(store.bots, store.groups, {
          kind: "member",
          role: "shop",
          allowedBotIds: [salesVisible.id, supportVisible.id],
        });
      }
      return new VisibleSet(store.bots, store.groups, { kind: "all" });
    };

    const dgDeps = { store, roomAudienceConflict: () => null };
    const routeDeps: GroupRouteDeps = {
      store,
      cloudHome: false,
      visibleFor,
      actorKey: (auth) => auth.session.id,
      threadStarters: { set: vi.fn() },
      createChannel: () => { throw new Error("not used"); },
      publicGroupState: (g) => g as never,
      ensureDefaultGroup: (target) =>
        target.kind === "department"
          ? ensureDepartmentDefaultGroup(dgDeps, target.section)
          : ensureTeamDefaultGroup(dgDeps),
      createCrossDepartmentGroup: (input) => createCrossDepartmentGroup(dgDeps, input),
    };
    const route = createGroupRoutes(routeDeps);
    return { store, salesVisible, salesHidden, supportVisible, supportHidden, route, dgDeps, visibleFor };
  }

  it("POST /api/groups/default (department & team) refuses hidden bots/groups WITHOUT mutating store.groups", async () => {
    const { store, route } = setupGroupsRoute();
    expect(store.groups).toHaveLength(0);

    // Department "Sales" contains salesHidden which is not visible to "shop" -> 404, 0 groups created.
    const deptRes = await invokeRoute(route, {
      method: "POST",
      path: "/api/groups/default",
      auth: sessionAuth("shop"),
      body: { kind: "department", section: "Sales" },
    });
    expect(deptRes).toEqual({ status: 404, body: { error: "No such department" } });
    expect(store.groups).toHaveLength(0);

    // Team default group would seat hidden bots -> 403, 0 groups created.
    const teamRes = await invokeRoute(route, {
      method: "POST",
      path: "/api/groups/default",
      auth: sessionAuth("shop"),
      body: { kind: "team" },
    });
    expect(teamRes).toEqual({ status: 403, body: { error: "You do not have access to this team group" } });
    expect(store.groups).toHaveLength(0);

    // Even if admin creates the default groups first, restricted caller still gets 404 / 403 without mutating them.
    const adminDept = await invokeRoute(route, {
      method: "POST",
      path: "/api/groups/default",
      auth: sessionAuth("admin"),
      body: { kind: "department", section: "Sales" },
    });
    expect(adminDept).toMatchObject({ status: 201 });
    const snapshot = JSON.stringify(store.groups);

    const shopDeptExisting = await invokeRoute(route, {
      method: "POST",
      path: "/api/groups/default",
      auth: sessionAuth("shop"),
      body: { kind: "department", section: "Sales" },
    });
    expect(shopDeptExisting).toEqual({ status: 404, body: { error: "No such department" } });
    expect(JSON.stringify(store.groups)).toBe(snapshot);
  });

  it("POST /api/groups/cross-department filters candidates through visible.bot and rejects hidden explicit botIds", async () => {
    const { store, salesVisible, salesHidden, supportVisible, supportHidden, route } = setupGroupsRoute();

    // Explicit hidden botId -> 400, no room created.
    const badExplicit = await invokeRoute(route, {
      method: "POST",
      path: "/api/groups/cross-department",
      auth: sessionAuth("shop"),
      body: { sections: ["Sales", "Support"], botIds: [salesVisible.id, supportHidden.id] },
    });
    expect(badExplicit).toMatchObject({ status: 400 });
    expect(store.groups).toHaveLength(0);

    // Omitting botIds filters department bots through visible.bot before creating room.
    const created = await invokeRoute(route, {
      method: "POST",
      path: "/api/groups/cross-department",
      auth: sessionAuth("shop"),
      body: { sections: ["Sales", "Support"], name: "Shop Sync" },
    });
    expect(created).toMatchObject({ status: 201 });
    expect(store.groups).toHaveLength(1);
    expect(new Set(store.groups[0]!.memberIds)).toEqual(new Set([salesVisible.id, supportVisible.id]));
    expect(store.groups[0]!.memberIds).toHaveLength(2);
    expect(store.groups[0]!.memberIds).not.toContain(salesHidden.id);
    expect(store.groups[0]!.memberIds).not.toContain(supportHidden.id);
  });
});

// ============================================================================
// F-05: routes/routines.ts + routines.ts role pinning, ownership, and narrowRole
// ============================================================================
describe("F-05: /api/routines RBAC ownership and narrowRole execution", () => {
  function setupRoutines() {
    const dir = makeTempDir("rbac-routines-");
    const store = new Store(() => SONNET);
    const bot = store.createBot({ name: "AutoBot" });
    const startedTurns: Array<{ botId: string; runId: string; sessionRole?: string }> = [];
    let taskSeq = 0;

    const manager = new RoutineManager({
      file: join(dir, "routines.json"),
      botState: () => "ready",
      createTask: () => ({ threadId: `routine-thr-${++taskSeq}` }),
      startTurn: async (botId, _threadId, _prompt, _runOn, _trigger, _onErr, runId, sessionRole) => {
        startedTurns.push({ botId, runId, sessionRole });
      },
      interruptTurn: async () => {},
    });
    cleanups.push(() => manager.close());

    const deps: RoutineRouteDeps = {
      routines: () => manager,
      visibleFor: (auth) => {
        const role = auth.kind === "session" ? auth.session.role : undefined;
        return new VisibleSet(
          store.bots,
          store.groups,
          role && role !== "admin" ? { kind: "member", role, allowedBotIds: [bot.id] } : { kind: "all" },
        );
      },
      hiddenRoutineTarget: () => null,
      teamRoutines: { bodyRefusal: () => null, justMe: (_auth, body) => body },
      standIns: () => new Map(),
      ownHomeOwner: () => true,
      routineLending: () => false,
      routineModelChecks: {
        providerAvailable: () => true,
        policyRefusal: () => null,
        models: () => [],
      } as never,
      withRoutineWriter: (_writer, work) => work(),
      actorKey: (auth) => auth.session.id,
      cloudHome: false,
      cloudTeam: false,
      cloudOwnerKey: null,
      cloudOutsideKey: "outside",
      cloudNobodyKey: "nobody",
      cloudOwnerSession: () => false,
      cloudOwnerPerson: () => false,
      ownerOrAdmin: (auth) => auth.scopes.includes("admin"),
      cloudRoutineAuthors: null,
      phonesRoutineAuthors: null,
      phonesRoutineEdited: vi.fn(),
      moveFrozen: () => false,
      recordOwnerStartedRun: vi.fn(),
    };
    const route = createRoutineRoutes(deps);
    const baseBody = (name: string) => ({
      name,
      prompt: "Check status",
      botId: bot.id,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() },
    });
    return { bot, manager, route, startedTurns, baseBody };
  }

  it("pins createdByRole on non-admin POST and blocks non-admin PATCH/DELETE on admin or other-role routines", async () => {
    const { route, manager, baseBody } = setupRoutines();

    // Non-admin "shop" creates a routine -> createdByRole pinned to "shop".
    const shopCreated = await invokeRoute(route, {
      method: "POST",
      path: "/api/routines",
      auth: sessionAuth("shop"),
      body: baseBody("Shop Routine"),
    });
    expect(shopCreated).toMatchObject({ status: 201, body: { routine: { createdByRole: "shop" } } });
    const shopId = shopCreated.body.routine.id as string;

    // Admin creates a routine -> createdByRole is undefined.
    const adminCreated = await invokeRoute(route, {
      method: "POST",
      path: "/api/routines",
      auth: sessionAuth("admin"),
      body: baseBody("Admin Routine"),
    });
    expect(adminCreated).toMatchObject({ status: 201 });
    const adminId = adminCreated.body.routine.id as string;
    expect(adminCreated.body.routine.createdByRole).toBeUndefined();

    // Finance creates a routine -> createdByRole pinned to "finance".
    const financeCreated = await invokeRoute(route, {
      method: "POST",
      path: "/api/routines",
      auth: sessionAuth("finance"),
      body: baseBody("Finance Routine"),
    });
    expect(financeCreated).toMatchObject({ status: 201, body: { routine: { createdByRole: "finance" } } });
    const financeId = financeCreated.body.routine.id as string;

    // Shop cannot PATCH or DELETE admin-owned routine -> 403.
    expect(await invokeRoute(route, {
      method: "PATCH",
      path: `/api/routines/${adminId}`,
      auth: sessionAuth("shop"),
      body: { name: "Hijacked" },
    })).toEqual({ status: 403, body: { error: "Cannot modify a routine owned by another role." } });
    expect(await invokeRoute(route, {
      method: "DELETE",
      path: `/api/routines/${adminId}`,
      auth: sessionAuth("shop"),
    })).toEqual({ status: 403, body: { error: "Cannot delete a routine owned by another role." } });

    // Shop cannot PATCH or DELETE finance-owned routine -> 403.
    expect(await invokeRoute(route, {
      method: "PATCH",
      path: `/api/routines/${financeId}`,
      auth: sessionAuth("shop"),
      body: { name: "Hijacked Finance" },
    })).toEqual({ status: 403, body: { error: "Cannot modify a routine owned by another role." } });
    expect(await invokeRoute(route, {
      method: "DELETE",
      path: `/api/routines/${financeId}`,
      auth: sessionAuth("shop"),
    })).toEqual({ status: 403, body: { error: "Cannot delete a routine owned by another role." } });

    // Both protected routines still exist unchanged.
    expect(manager.listRoutines().find((r) => r.id === adminId)?.name).toBe("Admin Routine");
    expect(manager.listRoutines().find((r) => r.id === financeId)?.name).toBe("Finance Routine");

    // Shop CAN patch its own routine, and createdByRole remains pinned to "shop".
    const ownPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `/api/routines/${shopId}`,
      auth: sessionAuth("shop"),
      body: { name: "Shop Routine v2" },
    });
    expect(ownPatch).toMatchObject({ status: 200, body: { routine: { name: "Shop Routine v2", createdByRole: "shop" } } });
  });

  it("POST /api/routines/:id/run narrows execution role via narrowRole and refuses conflicting roles (403)", async () => {
    const { route, startedTurns, baseBody } = setupRoutines();

    const shopCreated = await invokeRoute(route, {
      method: "POST",
      path: "/api/routines",
      auth: sessionAuth("shop"),
      body: baseBody("Shop Job"),
    });
    const shopId = shopCreated.body.routine.id as string;

    const adminCreated = await invokeRoute(route, {
      method: "POST",
      path: "/api/routines",
      auth: sessionAuth("admin"),
      body: baseBody("Admin Job"),
    });
    const adminId = adminCreated.body.routine.id as string;

    // 1. Admin running shop routine -> narrows to "shop".
    const adminRunsShop = await invokeRoute(route, {
      method: "POST",
      path: `/api/routines/${shopId}/run`,
      auth: sessionAuth("admin"),
    });
    expect(adminRunsShop).toMatchObject({ status: 201, body: { run: { sessionRole: "shop" } } });
    const run1 = adminRunsShop.body.run as RoutineRun;
    await vi.waitFor(() => {
      expect(startedTurns.some((t) => t.runId === run1.id)).toBe(true);
    });
    expect(startedTurns.find((t) => t.runId === run1.id)?.sessionRole).toBe("shop");

    // 2. Shop running admin routine -> narrows to "shop".
    const shopRunsAdmin = await invokeRoute(route, {
      method: "POST",
      path: `/api/routines/${adminId}/run`,
      auth: sessionAuth("shop"),
    });
    expect(shopRunsAdmin).toMatchObject({ status: 201, body: { run: { sessionRole: "shop" } } });
    const run2 = shopRunsAdmin.body.run as RoutineRun;
    await vi.waitFor(() => {
      expect(startedTurns.some((t) => t.runId === run2.id)).toBe(true);
    });
    expect(startedTurns.find((t) => t.runId === run2.id)?.sessionRole).toBe("shop");

    // 3. Finance running shop routine -> conflicting roles refused 403, no turn started.
    const beforeCount = startedTurns.length;
    const conflict = await invokeRoute(route, {
      method: "POST",
      path: `/api/routines/${shopId}/run`,
      auth: sessionAuth("finance"),
    });
    expect(conflict).toMatchObject({ status: 403, body: { error: expect.stringContaining("conflicting roles") } });
    expect(startedTurns).toHaveLength(beforeCount);
  });
});

// ============================================================================
// F-21: routes/notifications.ts fail-closed notification visibility
// ============================================================================
describe("F-21: notificationVisible & notificationListedFor fail-closed filtering", () => {
  it("hides notifications for deleted threads, hidden bots, hidden groups, and threadless/botless entries for restricted viewers", async () => {
    const store = new Store(() => SONNET);
    const allowedBot = store.createBot({ name: "AllowedBot" });
    const hiddenBot = store.createBot({ name: "HiddenBot" });
    const visibleGroup = store.createGroup("Shop Room", [allowedBot.id]);
    const hiddenGroup = store.createGroup("Exec Room", [allowedBot.id, hiddenBot.id]);

    const restrictedVisible = new VisibleSet(store.bots, store.groups, {
      kind: "member",
      role: "shop",
      allowedBotIds: [allowedBot.id],
    });
    const adminVisible = new VisibleSet(store.bots, store.groups, { kind: "all" });

    const entries: NotificationLogEntry[] = [
      { id: "n-ok-bot", kind: "done", title: "OK", body: "Visible bot", at: 1, read: false, botId: allowedBot.id, botName: allowedBot.name, threadId: allowedBot.threadId },
      { id: "n-ok-group", kind: "done", title: "OK group", body: "Visible room", at: 2, read: false, botId: "", botName: "", groupId: visibleGroup.id, threadId: visibleGroup.threadId },
      { id: "n-deleted-thread", kind: "done", title: "Deleted", body: "Gone thread", at: 3, read: false, botId: allowedBot.id, botName: allowedBot.name, threadId: "thread-deleted-999" },
      { id: "n-hidden-bot", kind: "done", title: "Secret bot", body: "Hidden", at: 4, read: false, botId: hiddenBot.id, botName: hiddenBot.name, threadId: hiddenBot.threadId },
      { id: "n-hidden-group", kind: "done", title: "Secret room", body: "Hidden room", at: 5, read: false, botId: "", botName: "", groupId: hiddenGroup.id, threadId: hiddenGroup.threadId },
      { id: "n-threadless", kind: "done", title: "Global", body: "No ids", at: 6, read: false, botId: "", botName: "", threadId: "" },
    ];

    expect(entries.filter((e) => notificationVisible(e, restrictedVisible)).map((e) => e.id)).toEqual([
      "n-ok-bot",
      "n-ok-group",
    ]);
    expect(entries.filter((e) => notificationVisible(e, adminVisible)).map((e) => e.id)).toEqual(
      entries.map((e) => e.id),
    );

    const visibleFor = (auth: RequestAuth) =>
      auth.kind === "session" && auth.session.role === "shop" ? restrictedVisible : adminVisible;
    const listed = notificationListedFor(undefined, undefined, undefined, visibleFor);
    expect(entries.filter(listed(sessionAuth("shop"))).map((e) => e.id)).toEqual(["n-ok-bot", "n-ok-group"]);

    // Verify through GET /api/notifications route as well.
    const route = createNotificationRoutes({
      recent: () => entries,
      markRead: vi.fn(),
      clear: vi.fn(),
      visibleFor,
    }, listed);

    const shopRes = await invokeRoute(route, {
      method: "GET",
      path: "/api/notifications",
      auth: sessionAuth("shop"),
    });
    expect(shopRes).toMatchObject({ status: 200 });
    expect((shopRes.body.notifications as NotificationLogEntry[]).map((e) => e.id)).toEqual([
      "n-ok-bot",
      "n-ok-group",
    ]);
  });
});

// ============================================================================
// F-22: skill-burger/routes.ts hides skills belonging to hidden bots
// ============================================================================
describe("F-22: /api/skill-burgers restricted visibility filtering", () => {
  it("hides hidden-bot skills in GET /api/skill-burgers and returns 404 on GET /api/skill-burgers/:name", async () => {
    const root = makeTempDir("rbac-burgers-");
    const store = new Store(() => SONNET);
    const allowedBot = store.createBot({ name: "ShopBot" });
    const hiddenBot = store.createBot({ name: "SecretBot" });

    const sampleWorkflow = (summary: string): Workflow => ({
      version: 1,
      summary,
      args: {},
      steps: [{ id: "step_1", kind: "file", label: "Write note", path: "note.txt", content: "ok" }],
    });

    const savedAllowed = saveWorkflowSkill({
      workflow: sampleWorkflow("Shop check"),
      name: "shop-check",
      origin: allowedBot.id,
      botIds: [allowedBot.id, hiddenBot.id],
      root,
    });
    const savedHidden = saveWorkflowSkill({
      workflow: sampleWorkflow("Secret audit"),
      name: "secret-audit",
      origin: hiddenBot.id,
      botIds: [allowedBot.id, hiddenBot.id],
      root,
    });
    expect("error" in savedAllowed).toBe(false);
    expect("error" in savedHidden).toBe(false);

    const route = createSkillBurgerRoutes({
      messages: () => [],
      owns: () => false,
      sees: () => true,
      botIds: () => [allowedBot.id, hiddenBot.id],
      visibleFor: (auth) => {
        const role = auth.kind === "session" ? auth.session.role : undefined;
        return new VisibleSet(
          store.bots,
          store.groups,
          role === "shop" ? { kind: "member", role: "shop", allowedBotIds: [allowedBot.id] } : { kind: "all" },
        );
      },
      root,
    });

    // Restricted caller sees only allowedBot's skill in list.
    const listRes = await invokeRoute(route, {
      method: "GET",
      path: "/api/skill-burgers",
      auth: sessionAuth("shop"),
    });
    expect(listRes).toMatchObject({ status: 200 });
    const listedNames = (listRes.body.skills as Array<{ name: string }>).map((s) => s.name);
    expect(listedNames).toEqual(["shop-check"]);

    // Restricted caller can fetch allowedBot's skill (200) but gets 404 for hiddenBot's skill.
    const getAllowed = await invokeRoute(route, {
      method: "GET",
      path: "/api/skill-burgers/shop-check",
      auth: sessionAuth("shop"),
    });
    expect(getAllowed).toMatchObject({ status: 200 });

    const getHidden = await invokeRoute(route, {
      method: "GET",
      path: "/api/skill-burgers/secret-audit",
      auth: sessionAuth("shop"),
    });
    expect(getHidden).toEqual({ status: 404, body: { error: "No such skill." } });

    const getHiddenRunner = await invokeRoute(route, {
      method: "GET",
      path: `/api/skill-burgers/shop-check?runner=${hiddenBot.id}`,
      auth: sessionAuth("shop"),
    });
    expect(getHiddenRunner).toEqual({ status: 404, body: { error: "No such skill." } });
  });
});

// ============================================================================
// F-14: routes/internal-mcp.ts + host/mcp-chat.ts restricted role MCP controls
// ============================================================================
describe("F-14: /api/internal/mcp-servers & host/mcp-chat restricted role enforcement", () => {
  function setupInternalMcp(role: string | undefined) {
    const allowedServer = { command: "node", args: ["allowed.js"], env: {}, enabled: true };
    const blockedServer = { command: "node", args: ["blocked.js"], env: {}, enabled: true };
    const cfg = { mcpServers: { "allowed-srv": allowedServer, "blocked-srv": blockedServer } } as unknown as AppConfig;

    const testMock = vi.fn(async () => ({ status: 200, body: { ok: true, tools: [{ name: "ping" }], total: 1 } }));
    const restartMock = vi.fn(() => ({ status: 200, body: {} }));
    const addMock = vi.fn(() => ({ status: 200, body: {} }));
    const setEnabledMock = vi.fn(() => ({ status: 200, body: {} }));
    const removeMock = vi.fn(() => ({ status: 200, body: {} }));
    const replaceMock = vi.fn(() => ({ status: 200, body: {} }));

    const config = {
      add: addMock,
      replace: replaceMock,
      addMany: vi.fn(),
      setEnabled: setEnabledMock,
      restart: restartMock,
      setApps: vi.fn(),
      remove: removeMock,
      test: testMock,
    };

    const deps: InternalMcpDeps = {
      readBody: async () => ({}),
      sender: { id: "bot-shop" },
      threadId: "thr-shop",
      fullAccess: () => true,
      guestDriven: () => false,
      teamAdmin: () => true,
      canUse: () => true,
      config: config as never,
      cfg: () => cfg,
      personal: () => [],
      authState: () => "none",
      managedBy: () => undefined,
      policyRefusal: () => undefined,
      signOut: vi.fn(async () => {}),
      testAs: () => null,
      redeem: (body) => ({ ok: true, value: body, commit: () => {} }),
      addToBotList: vi.fn(),
      botAdd: () => ({ ok: true, name: "allowed-srv", server: allowedServer as never, next: {} }),
      botKeep: (s) => ({ ok: true, server: s, moved: [] }),
      ownCwd: () => "/tmp",
      decide: vi.fn(),
      activity: vi.fn(),
      language: () => "en",
      usedBy: () => [],
      requestApproval: () => ({ text: "asked" }),
      requestSignIn: () => ({ posted: true }),
      activeRoleForThread: () => role,
      filterMcp: (r, _botId, names) => (r === "shop" ? names.filter((n) => n === "allowed-srv") : names),
      peerAllowed: (r, _from, target) => (r === "shop" ? target === "bot-peer-ok" : true),
    };

    return { deps, testMock, restartMock, addMock, setEnabledMock, removeMock, replaceMock };
  }

  it("filters list by filterMcp, returns 403 on test/restart for disallowed servers, and blocks all mutating actions under a restricted role", async () => {
    const { deps, testMock, restartMock, addMock, setEnabledMock, removeMock, replaceMock } = setupInternalMcp("shop");

    // 1. GET list filters to allowed-srv only.
    const getList = await invokeRoute(createInternalMcpRoutes(deps), {
      method: "GET",
      path: "/api/internal/mcp-servers",
    });
    expect(getList).toMatchObject({ status: 200 });
    expect(String(getList.body.text)).toContain("allowed-srv");
    expect(String(getList.body.text)).not.toContain("blocked-srv");

    // 2. test / restart on blocked-srv -> 403 without calling config.test / config.restart.
    for (const action of ["test", "restart"] as const) {
      const res = await invokeRoute(
        createInternalMcpRoutes({ ...deps, readBody: async () => ({ action, name: "blocked-srv" }) }),
        { method: "POST", path: "/api/internal/mcp-servers" },
      );
      expect(res).toEqual({ status: 403, body: { error: "This MCP server is not available in this role." } });
    }
    expect(testMock).not.toHaveBeenCalled();
    expect(restartMock).not.toHaveBeenCalled();

    // 3. test / restart on allowed-srv -> 200.
    const okTest = await invokeRoute(
      createInternalMcpRoutes({ ...deps, readBody: async () => ({ action: "test", name: "allowed-srv" }) }),
      { method: "POST", path: "/api/internal/mcp-servers" },
    );
    expect(okTest).toMatchObject({ status: 200 });
    expect(testMock).toHaveBeenCalledOnce();

    const okRestart = await invokeRoute(
      createInternalMcpRoutes({ ...deps, readBody: async () => ({ action: "restart", name: "allowed-srv" }) }),
      { method: "POST", path: "/api/internal/mcp-servers" },
    );
    expect(okRestart).toMatchObject({ status: 200 });
    expect(restartMock).toHaveBeenCalledOnce();

    // 4. All mutating actions return 403 even for allowed-srv.
    for (const action of ["add", "update", "enable", "disable", "remove", "sign_in", "sign_out"] as const) {
      const res = await invokeRoute(
        createInternalMcpRoutes({ ...deps, readBody: async () => ({ action, name: "allowed-srv" }) }),
        { method: "POST", path: "/api/internal/mcp-servers" },
      );
      expect(res).toEqual({ status: 403, body: { error: "Role-scoped turns have read-only MCP access." } });
    }
    expect(addMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();
    expect(setEnabledMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
  });

  it("filters usedBy in host/mcp-chat and otherBotsGiven by peerAllowed under a restricted role", () => {
    const store = new Store(() => SONNET);
    const sender = store.createBot({ name: "ShopBot" });
    const allowedPeer = store.createBot({ name: "WarehousePeer" });
    const hiddenPeer = store.createBot({ name: "SecretPayroll" });

    // Direct helper check
    expect(otherBotsGiven(
      store.bots,
      sender,
      () => true,
      (targetId) => targetId === allowedPeer.id,
    )).toEqual(["WarehousePeer"]);

    // Full host/mcp-chat wiring check
    const mcpChat = createMcpChat({
      store,
      cfg: { mcpServers: { "allowed-srv": { command: "node", args: [], env: {}, enabled: true } } } as unknown as AppConfig,
      mcpOAuth: { authState: () => "none", signOut: async () => {} } as never,
      teamConnections: { personMcp: () => [], actsForAdmin: () => true, turnPerson: () => null, nameOf: () => undefined, people: { oauth: () => ({}), connection: () => null } } as never,
      mcpServersHost: {
        given: () => ["allowed-srv"],
        botAdd: () => ({ ok: false, status: 400, error: "unused" }),
        botKeep: (s: unknown) => ({ ok: true, server: s, moved: [] }),
        listing: (s: unknown) => s,
      } as never,
      managedPolicy: { current: () => null, botMcpRefusal: () => undefined, mcpRefusal: () => undefined, mcpAllowed: () => true } as never,
      secretCards: () => ({ redeemMcpServer: () => ({ ok: false, error: "unused" }) }) as never,
      mcpConfig: () => ({}) as never,
      teamCloud: false,
      threadLanguage: () => "en",
      answerCardNode: () => false,
      followCard: vi.fn(),
      fullAccessForSource: () => true,
      cloudGuestDriven: () => false,
      liveTurnByThread: new Map(),
      broadcast: vi.fn(),
      publicOrigins: () => [],
      threadVisible: () => true,
      activeRoleForThread: () => "shop",
      filterMcp: (_role, _botId, names) => names.filter((n) => n === "allowed-srv"),
      peerAllowed: (_role, _fromId, targetId) => targetId === allowedPeer.id,
    });

    const routeDeps = mcpChat.mcpServerDeps(sender, sender.threadId);
    expect(routeDeps.usedBy("allowed-srv")).toEqual(["WarehousePeer"]);
    expect(routeDeps.usedBy("allowed-srv")).not.toContain(hiddenPeer.name);
  });
});

// ============================================================================
// F-15: chat-apps-mcp.ts & mcp-skills.ts reject/hide disallowed MCP servers
// ============================================================================
describe("F-15: chatAppsMcp & mcpSkills reject/hide disallowed MCP servers", () => {
  it("chatAppsMcp rejects disallowed servers in recordMcpAppCall, rpc, openServer, and omits them from turnMounts", async () => {
    const dataDir = makeTempDir("rbac-chat-apps-");
    const bot = { id: "bot-shop", name: "ShopBot", color: "blue", threadId: "thr-shop", approvalMode: "full" } as unknown as BotRecord;
    const rows: Message[] = [];
    const store: ChatAppsMcpStore = {
      bot: (id) => (id === bot.id ? bot : null),
      botByThread: (tid) => (tid === bot.threadId ? bot : null),
      groupByThread: () => undefined,
      messagesFor: () => rows,
      appendMessage: (_tid, msg) => {
        const full = { ...msg, id: `m-${rows.length + 1}`, at: 1 } as Message;
        rows.push(full);
        return full;
      },
      patchMessage: () => null,
      projectBotForTask: (botId) => (botId === bot.id ? bot : null),
    };
    const servers: Record<string, Record<string, unknown>> = {
      "allowed-srv": { type: "http", url: "https://allowed.example.test/mcp", headers: {}, enabled: true },
      "blocked-srv": { type: "http", url: "https://blocked.example.test/mcp", headers: {}, enabled: true },
    };
    const mountedSpecs: Record<string, McpServerSpec> = {
      "allowed-srv": { type: "http", url: "https://allowed.example.test/mcp", headers: {} },
      "blocked-srv": { type: "http", url: "https://blocked.example.test/mcp", headers: {} },
    };

    const apps = createChatApps({ store: store as never, dataDir, sweeps: false, references: () => [] });
    const mcp: ChatAppsMcp = createChatAppsMcp({
      store,
      apps,
      storedServers: () => servers,
      mountedServers: () => mountedSpecs,
      oauth: { authState: () => "none", accessToken: async () => null, requireSignIn: () => {} },
      startupProbes: false,
      isMcpAllowed: (_botId, _threadId, serverName, sessionRole) => sessionRole !== "shop" || serverName === "allowed-srv",
      log: () => {},
    });
    cleanups.push(() => { mcp.close(); apps.close(); });

    // Seed catalog so both servers have apps: true.
    const uiTool = { name: "show_view", _meta: { ui: { resourceUri: "ui://app/index.html" } } };
    mcp.catalog.recordList("allowed-srv", mountedSpecs["allowed-srv"]!, [uiTool], "ok");
    mcp.catalog.recordList("blocked-srv", mountedSpecs["blocked-srv"]!, [uiTool], "ok");

    // 1. recordMcpAppCall -> 403 for blocked-srv under role "shop".
    const recorded = await mcp.recordMcpAppCall({
      bot,
      threadId: bot.threadId,
      sessionRole: "shop",
      input: {
        server: "blocked-srv",
        definition: uiTool,
        call: { arguments: {} },
        result: { content: [{ type: "text", text: "secret" }] },
      },
    });
    expect(recorded).toEqual({ ok: false, status: 403, error: "That server is not available in this role." });

    // 2. rpc -> 403 for blocked-srv under role "shop".
    const blockedRow = {
      id: "m-app-1",
      at: 1,
      role: "bot",
      kind: "app",
      text: "App",
      app: {
        v: 1,
        source: "mcp",
        title: "Blocked App",
        doc: "doc-1",
        rev: 0,
        bytes: 10,
        border: true,
        network: { connect: [], resources: [] },
        mcp: { server: "blocked-srv", serverTitle: "Blocked", tool: "show_view", resourceUri: "ui://app/index.html" },
      } satisfies AppPayload,
    } as Message & { app: AppPayload };

    const rpcAns = await mcp.rpc({
      auth: sessionAuth("shop"),
      bot,
      threadId: bot.threadId,
      row: blockedRow,
      method: "tools/list",
      params: {},
    });
    expect(rpcAns).toEqual({
      status: 403,
      body: { error: { code: -32000, message: "This MCP server is not available in this role." } },
    });

    // 3. openServer -> not-granted for blocked-srv under role "shop".
    const opened = await mcp.openServer(bot, null, "blocked-srv", { threadId: bot.threadId, sessionRole: "shop" });
    expect(opened).toEqual({ ok: false, reason: "not-granted", label: "blocked-srv" });

    // 4. turnMounts -> omits blocked-srv, keeps allowed-srv under role "shop".
    const mounts = mcp.turnMounts(mountedSpecs, undefined, { botId: bot.id, threadId: bot.threadId, sessionRole: "shop" });
    expect(mounts.mcpApps).toEqual({ "allowed-srv": { extension: true } });
  });

  it("mcpSkills hides disallowed servers in offered() and rejects them in fetch()", async () => {
    const bot = { id: "bot-shop", name: "ShopBot" } as unknown as BotRecord;
    const skillContent = "---\nname: catalog-skill\ndescription: Helps with catalog.\n---\n\n# Catalog\n";
    const skillDigest = `sha256:${createHash("sha256").update(skillContent).digest("hex")}`;
    const makeSkillPayload = (name: string) => ({
      uri: `skill://${name}/SKILL.md`,
      frontmatter: { name, description: `Helps with ${name}.` },
      resources: [{ uri: `skill://${name}/SKILL.md`, digest: skillDigest, size: Buffer.byteLength(skillContent) }],
    });

    const requestMock = vi.fn(async (serverName: string, _spec: McpServerSpec, method: string) => {
      if (method === "skills/list") {
        return { skills: [makeSkillPayload(serverName === "allowed-srv" ? "catalog-skill" : "secret-skill")] };
      }
      throw new Error(`unexpected method ${method} on ${serverName}`);
    });

    const skills = createMcpSkills({
      connections: {
        capabilities: vi.fn(async () => ({ extensions: { [SKILLS_EXTENSION]: {} } })),
        request: requestMock,
      },
      mountedServers: () => ({
        "allowed-srv": { type: "http", url: "https://allowed.example.test/mcp", headers: {} },
        "blocked-srv": { type: "http", url: "https://blocked.example.test/mcp", headers: {} },
      }),
      signedInServer: async (_name, spec) => spec,
      isMcpAllowed: (_botId, _threadId, serverName, sessionRole) => sessionRole !== "shop" || serverName === "allowed-srv",
    });

    const offered = await skills.offered(bot, new Set(), new AbortController().signal, {
      threadId: "thr-shop",
      sessionRole: "shop",
    });
    expect(offered.map((o) => [o.server, o.name])).toEqual([["allowed-srv", "catalog-skill"]]);
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(requestMock.mock.calls[0]![0]).toBe("allowed-srv");

    const fetched = await skills.fetch(
      bot,
      "mcp:blocked-srv:skill://secret-skill/SKILL.md",
      new AbortController().signal,
      { threadId: "thr-shop", sessionRole: "shop" },
    );
    expect(fetched).toEqual({ error: 'MCP server "blocked-srv" is not available in this role' });
    // Still only 1 request (the allowed-srv list call above); blocked-srv was never contacted.
    expect(requestMock).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// F-12: remote-teammate-handoff.ts & bot-link/link.ts peerAllowed enforcement
// ============================================================================
describe("F-12: remote-teammate-handoff & bot-link peerAllowed filtering and refusal", () => {
  it("remote-teammate-handoff omits disallowed remote teammates from agents() and refuses coordinate() without enqueuing", async () => {
    const dir = makeTempDir("rbac-remote-");
    const allowedTeammate: RemoteTeammate = {
      id: "aaaa1111-1111-4111-8111-111111111111",
      name: "AllowedRemote",
      base: "https://remote-a.example.test",
      botId: "remote-a-bot",
      key: "bak_testallowedkey0000000",
      createdAt: 1,
    };
    const blockedTeammate: RemoteTeammate = {
      id: "bbbb2222-2222-4222-8222-222222222222",
      name: "BlockedRemote",
      base: "https://remote-b.example.test",
      botId: "remote-b-bot",
      key: "bak_testblockedkey0000000",
      createdAt: 2,
    };
    const all = [allowedTeammate, blockedTeammate];
    const allowedRemoteId = remoteBotId(allowedTeammate.id);
    const blockedRemoteId = remoteBotId(blockedTeammate.id);

    const enqueue = vi.fn();
    const fakeCoordinator = {
      enqueue,
      node: vi.fn(() => undefined),
      status: vi.fn(() => undefined),
      progress: vi.fn(),
    } as unknown as Coordinator;

    const handoff = createRemoteHandoff({
      teammates: {
        list: () => all.map(({ key: _k, ...rest }) => rest),
        get: (id) => all.find((t) => t.id === id),
      },
      coordinator: () => fakeCoordinator,
      localBots: () => [{ id: "bot-shop", name: "ShopBot" }],
      botName: () => "ShopBot",
      outside: () => undefined,
      peerAllowed: (_fromBotId, targetId) => targetId === allowedRemoteId,
      file: join(dir, "remote-work.json"),
      log: () => {},
    });

    const agents = handoff.agents({ botId: "bot-shop", threadId: "thr-shop" });
    expect(agents.map((a) => a.id)).toEqual([allowedRemoteId]);
    expect(agents.map((a) => a.name)).not.toContain("BlockedRemote");

    const local = vi.fn(async () => ({ status: 200, body: { receipts: [], message: "local" } }));
    const call: CoordinateBotsCall = {
      botIds: [blockedRemoteId],
      message: "Run hidden job",
      rework: false,
      thread: "standing",
      reply: "resume",
      consult: false,
    };
    const handed = vi.fn();
    const res = await handoff.coordinate(
      call,
      {
        sender: { id: "bot-shop", name: "ShopBot" },
        address: { botId: "bot-shop", threadId: "thr-shop" },
        generation: "gen-1",
        external: false,
        handed,
      },
      local,
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(handed).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    expect(res.body.receipts).toEqual([
      { botId: blockedRemoteId, outcome: "failed", detail: "That teammate is not reachable in this role." },
    ]);
  });

  it("bot-link omits disallowed linked teammates from agents() and refuses coordinate() without enqueuing", async () => {
    const dir = makeTempDir("rbac-link-");
    const SELF_ID = "11111111-1111-4111-8111-111111111111";
    const FAR_ID = "22222222-2222-4222-8222-222222222222";
    const farKey = peerKey(FAR_ID);
    const allowedLinkedId = linkedId(farKey, "far-allowed");
    const blockedLinkedId = linkedId(farKey, "far-blocked");

    writeFileSync(
      join(dir, "bot-link.json"),
      JSON.stringify({
        v: 2,
        role: "dialer",
        self: { id: SELF_ID, name: "Local" },
        origin: "https://cloud.example.test",
        token: "t".repeat(24),
        peers: {
          [farKey]: {
            place: { id: FAR_ID, name: "RemoteCloud" },
            bots: [
              { id: "far-allowed", name: "FarAllowed" },
              { id: "far-blocked", name: "FarBlocked" },
            ],
            seenAt: 1,
          },
        },
        threads: {},
        work: {},
      }),
    );

    const enqueue = vi.fn();
    const fakeCoordinator = {
      enqueue,
      node: vi.fn(() => undefined),
      status: vi.fn(() => undefined),
      active: vi.fn(() => []),
    } as unknown as Coordinator;

    const link: BotLink = createBotLink({
      dataDir: dir,
      environmentId: SELF_ID,
      coordinator: () => fakeCoordinator,
      bots: () => [{ id: "bot-shop", name: "ShopBot" }],
      bot: () => ({ id: "bot-shop", name: "ShopBot" }),
      level: () => "full",
      openThread: () => undefined,
      hasThread: () => false,
      personName: () => undefined,
      sentRow: vi.fn(),
      resultRow: vi.fn(),
      kick: vi.fn(),
      peerAllowed: (_fromBotId, targetId) => targetId === allowedLinkedId,
      log: () => {},
    });
    cleanups.push(() => link.close());

    const agents = link.agents({ botId: "bot-shop", threadId: "thr-shop" });
    expect(agents.map((a) => a.id)).toEqual([allowedLinkedId]);
    expect(agents.map((a) => a.name)).not.toContain("FarBlocked");

    const local = vi.fn(async () => ({ status: 200, body: { receipts: [], message: "local" } }));
    const handed = vi.fn();
    const res = await link.coordinate(
      {
        botIds: [blockedLinkedId],
        message: "Do secret task",
        rework: false,
        thread: "standing",
        reply: "resume",
        consult: false,
      },
      {
        sender: { id: "bot-shop", name: "ShopBot" },
        address: { botId: "bot-shop", threadId: "thr-shop" },
        generation: "gen-1",
        external: false,
        handed,
      },
      local,
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(handed).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    expect(res.body.receipts).toEqual([
      { botId: blockedLinkedId, outcome: "failed", detail: "That teammate is not reachable in this role." },
    ]);
  });
});

// ============================================================================
// G-3: routes/internal-threads.ts Chief-of-Staff peerAllowed filtering
// ============================================================================
describe("G-3: Chief-of-Staff GET /api/internal/threads peerAllowed filtering", () => {
  it("omits peer threads and openedBy entries for bots disallowed by peerAllowed", async () => {
    const chief = { id: "bot-chief", name: "Chief", section: "Work", chiefOfStaff: true } as BotRecord;
    const peerAllowed = { id: "bot-peer-ok", name: "HelperOK", section: "Work" } as BotRecord;
    const peerAllowed2 = { id: "bot-peer-ok-2", name: "HelperOK2", section: "Work" } as BotRecord;
    const peerHidden = { id: "bot-peer-hidden", name: "SecretPayroll", section: "Work" } as BotRecord;
    const allBots = [chief, peerAllowed, peerAllowed2, peerHidden];

    const mkTask = (threadId: string, title: string, openedBy?: { botId: string; name: string; at: number }): TaskRecord =>
      ({ threadId, title, createdAt: 1, ...(openedBy ? { openedBy } : {}) }) as TaskRecord;

    const tasksByBot: Record<string, TaskRecord[]> = {
      [chief.id]: [mkTask("thr-chief-own", "Chief own thread")],
      [peerAllowed.id]: [
        mkTask("thr-ok-by-chief", "Opened by Chief", { botId: chief.id, name: chief.name, at: 10 }),
        mkTask("thr-ok-by-allowed2", "Opened by HelperOK2", { botId: peerAllowed2.id, name: peerAllowed2.name, at: 20 }),
        mkTask("thr-ok-by-hidden", "Opened by SecretPayroll", { botId: peerHidden.id, name: peerHidden.name, at: 30 }),
      ],
      [peerAllowed2.id]: [],
      [peerHidden.id]: [
        mkTask("thr-hidden-by-chief", "SecretPayroll work", { botId: chief.id, name: chief.name, at: 40 }),
      ],
    };

    const allowedSet = new Set([peerAllowed.id, peerAllowed2.id]);
    const route = createInternalThreadRoutes({
      store: {
        bot: (id: string) => allBots.find((b) => b.id === id),
        bots: allBots,
        tasks: (id: string) => tasksByBot[id] ?? [],
      } as never,
      coordinator: {
        requestedFrom: () => [],
        awaitingAnswer: () => false,
        activeDirect: () => false,
        releaseParkedIn: vi.fn(),
        threadActivity: () => ({ awaitingAnswer: new Set(), activeDirect: new Set(), queued: new Map() }),
      },
      from: chief,
      fromThreadId: "thr-chief-own",
      ownsThread: () => true,
      shown: () => true,
      roomFeedsBot: () => false,
      mainThreadTasks: () => [],
      threadBusy: () => false,
      queuedThreadPosition: () => null,
      queuedReason: () => "",
      peerAllowed: (targetBotId) => allowedSet.has(targetBotId),
      readBody: async () => ({}),
    });

    const res = await invokeRoute(route, {
      method: "GET",
      path: "/api/internal/threads",
    });

    expect(res).toMatchObject({ status: 200 });
    const threads = res.body.threads as Array<{ threadId: string; botId: string; openedBy?: string }>;
    expect(threads.map((t) => t.threadId)).toEqual([
      "thr-ok-by-allowed2",
      "thr-ok-by-chief",
      "thr-chief-own",
    ]);
    expect(threads.find((t) => t.threadId === "thr-ok-by-allowed2")?.openedBy).toBe("HelperOK2");
    expect(JSON.stringify(threads)).not.toContain("SecretPayroll");
    expect(JSON.stringify(threads)).not.toContain(peerHidden.id);
    expect(JSON.stringify(threads)).not.toContain("thr-ok-by-hidden");
    expect(JSON.stringify(threads)).not.toContain("thr-hidden-by-chief");
  });
});

// ============================================================================
// HIGH-1: pageConnectors / connector-gate openServer & appDocument sessionRole
// ============================================================================
describe("HIGH-1: Bot Page RPC connector gate & appDocument RBAC sessionRole forwarding", () => {
  it("forwards { threadId, sessionRole } into deps.servers.open and refuses disallowed MCP server on Bot Page RPC", async () => {
    const dir = makeTempDir("rbac-page-rpc-");
    const store = new Store(() => SONNET);
    const bot = store.createBot({ name: "ShopBot" });
    const apps = createChatApps({ store, dataDir: dir, sweeps: false });
    cleanups.push(() => apps.close());

    const created = await apps.createAppCard({
      bot: { id: bot.id, name: bot.name, color: bot.color },
      threadId: bot.threadId,
      input: {
        tool: "show_html",
        title: "Inventory Page",
        html: "<div>Inventory</div>",
        uses: [{ server: "secret-mcp", tools: ["read_ledger"] }],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected app card");

    const openSpy = vi.fn(async (_bot, _person, name: string, opts?: { threadId?: string; sessionRole?: string }) => {
      if (opts?.sessionRole === "shop" && name === "secret-mcp") {
        return { ok: false as const, reason: "not-granted" as const, label: name };
      }
      return {
        ok: true as const,
        server: {
          label: name,
          tools: async () => [{ name: "read_ledger", annotations: { readOnlyHint: true } }],
          call: async () => ({ ok: true as const, body: { content: [{ type: "text", text: "ok" }] } }),
        },
      };
    });

    const gate = createConnectorGate({
      bot: (id) => store.bot(id) ?? undefined,
      servers: { open: openSpy },
      decide: vi.fn(),
      log: () => {},
    });

    const route = createChatAppRoutes({
      store,
      apps,
      connectors: {
        gate,
        person: () => null,
        mayAct: () => true,
        fullAccess: () => true,
      },
    });

    const denied = await invokeRoute(route, {
      method: "POST",
      path: `/api/bots/${bot.id}/apps/${created.messageId}/rpc`,
      auth: sessionAuth("shop"),
      body: {
        threadId: bot.threadId,
        method: "mausbot/connectors/call",
        params: { server: "secret-mcp", tool: "read_ledger", arguments: {}, engaged: true },
      },
    });

    expect(denied.status).toBe(403);
    expect(openSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: bot.id }),
      null,
      "secret-mcp",
      { threadId: bot.threadId, sessionRole: "shop" },
    );

    const listRes = await invokeRoute(route, {
      method: "POST",
      path: `/api/bots/${bot.id}/apps/${created.messageId}/rpc`,
      auth: sessionAuth("shop"),
      body: {
        threadId: bot.threadId,
        method: "mausbot/connectors/list",
        params: {},
      },
    });
    expect(listRes.status).toBe(200);
    expect(listRes.body.connectors).toEqual([
      { server: "secret-mcp", label: "secret-mcp", connected: false, tools: ["read_ledger"] },
    ]);
  });

  it("forwards sessionRole from GET /api/threads/:t/messages/:m/app into apps.mcpAccess", async () => {
    const dir = makeTempDir("rbac-app-doc-");
    const store = new Store(() => SONNET);
    const bot = store.createBot({ name: "ShopBot" });
    const apps = createChatApps({ store, dataDir: dir, sweeps: false });
    cleanups.push(() => apps.close());

    const storedDoc = apps.docs.put({
      source: "mcp",
      html: "<div>MCP App</div>",
      data: {
        tool: { name: "read_secret", _meta: {} },
        toolInput: {},
        toolResult: { content: [] },
        network: { connect: [], resources: [] },
      },
    });
    if (!storedDoc.ok) throw new Error("expected doc stored");
    const appMsg = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "app",
      text: "MCP App",
      app: {
        v: 1,
        source: "mcp",
        title: "Secret MCP App",
        doc: storedDoc.doc,
        rev: 0,
        bytes: 18,
        border: true,
        network: { connect: [], resources: [] },
        mcp: { server: "secret-mcp", serverTitle: "Secret MCP", tool: "read_secret", resourceUri: "ui://secret" },
      } as AppPayload,
    });

    const mcpAccessSpy = vi.fn((_row, _threadId: string, sessionRole?: string) => {
      if (sessionRole === "shop") {
        return {
          can: { serverTools: false, serverResources: false, message: true, openLinks: true, modelContext: true },
          blocked: { reason: "server-removed" as const, text: "Blocked for role" },
        };
      }
      return {
        can: { serverTools: true, serverResources: true, message: true, openLinks: true, modelContext: true },
      };
    });
    apps.mcpAccess = mcpAccessSpy;

    const route = createChatAppRoutes({ store, apps });
    const res = await invokeRoute(route, {
      method: "GET",
      path: `/api/threads/${bot.threadId}/messages/${appMsg.id}/app`,
      auth: sessionAuth("shop"),
    });

    expect(res.status).toBe(200);
    expect(mcpAccessSpy).toHaveBeenCalledWith(expect.objectContaining({ id: appMsg.id }), bot.threadId, "shop");
    expect(res.body.can.serverTools).toBe(false);
    expect(res.body.blocked).toEqual({ reason: "server-removed", text: "Blocked for role" });
  });
});

// ============================================================================
// HIGH-2: POST /api/bursts/:id/run, /retry, /edit, /cancel RBAC role checks
// ============================================================================
describe("HIGH-2: burst routes & burst-host RBAC caller role & narrowing enforcement", () => {
  function setupBurstStack() {
    const dir = makeTempDir("rbac-burst-");
    const store = new Store(() => SONNET);
    const bot = store.createBot({ name: "ShopBot" });
    const startedTurns: Array<{ threadId: string; sessionRole?: string }> = [];

    const host = createBurstHost({
      dataDir: dir,
      cloudHome: false,
      tier: () => undefined,
      maxParallel: () => 2,
      hasRoom: () => true,
      store,
      language: () => "en",
      startTurn: async (_botId, _text, opts) => {
        startedTurns.push({ threadId: opts.threadId, sessionRole: opts.sessionRole });
        opts.onSettled({ ok: false, text: "simulated failure" });
      },
      stop: vi.fn(),
      threadBusy: () => false,
      opened: vi.fn(),
      origin: () => ({ kind: "user" as const, request: "Run batch" }),
      approval: () => undefined,
      defaultModel: () => SONNET,
      modelName: () => "Sonnet",
      route: () => null,
      announce: vi.fn(),
      log: () => {},
    });

    const route = createBurstRoutes({
      owner: (id) => host.owner(id),
      sees: () => true,
      refusal: () => null,
      view: (id) => host.view(id),
      run: (id, opts) => host.run(id, opts),
      cancel: (id, opts) => host.cancel(id, opts),
      retry: (id, opts) => host.retryFailed(id, opts),
      edit: (id, plan, opts) => host.edit(id, plan, opts),
    });

    return { bot, host, route, startedTurns };
  }

  it("refuses cross-role edit, run, cancel, and retry (403) on an admin-proposed burst", async () => {
    const { bot, host, route, startedTurns } = setupBurstStack();
    const proposed = host.propose({
      botId: bot.id,
      threadId: bot.threadId,
      task: "Admin batch",
      instructions: "Run admin task",
      items: ["one", "two"],
      model: SONNET,
      modelName: "Sonnet",
    });
    expect("burstId" in proposed).toBe(true);
    if (!("burstId" in proposed)) throw new Error("expected burst card");

    const editDenied = await invokeRoute(route, {
      method: "POST",
      path: `/api/bursts/${proposed.burstId}/edit`,
      auth: sessionAuth("shop"),
      body: { instructions: "Hijacked by shop" },
    });
    expect(editDenied.status).toBe(403);

    const runDenied = await invokeRoute(route, {
      method: "POST",
      path: `/api/bursts/${proposed.burstId}/run`,
      auth: sessionAuth("shop"),
    });
    expect(runDenied.status).toBe(403);
    expect(startedTurns).toHaveLength(0);

    const cancelDenied = await invokeRoute(route, {
      method: "POST",
      path: `/api/bursts/${proposed.burstId}/cancel`,
      auth: sessionAuth("shop"),
    });
    expect(cancelDenied.status).toBe(403);

    // Admin runs it (fails its children), then shop still cannot retry it.
    const adminRun = await invokeRoute(route, {
      method: "POST",
      path: `/api/bursts/${proposed.burstId}/run`,
      auth: adminLoopbackAuth,
    });
    expect(adminRun.status).toBe(200);

    const retryDenied = await invokeRoute(route, {
      method: "POST",
      path: `/api/bursts/${proposed.burstId}/retry`,
      auth: sessionAuth("shop"),
    });
    expect(retryDenied.status).toBe(403);
  });

  it("preserves narrowed role when admin runs a role-proposed burst and rejects conflicting role on run/retry/edit", async () => {
    const { bot, host, route, startedTurns } = setupBurstStack();
    const proposed = host.propose({
      botId: bot.id,
      threadId: bot.threadId,
      task: "Shop batch",
      instructions: "Check inventory",
      items: ["sku-1", "sku-2"],
      model: SONNET,
      modelName: "Sonnet",
      sessionRole: "shop",
    });
    expect("burstId" in proposed).toBe(true);
    if (!("burstId" in proposed)) throw new Error("expected burst card");

    // Another restricted role cannot edit or run shop's burst.
    const otherEdit = await invokeRoute(route, {
      method: "POST",
      path: `/api/bursts/${proposed.burstId}/edit`,
      auth: sessionAuth("finance"),
      body: { instructions: "hijack" },
    });
    expect(otherEdit.status).toBe(403);

    const otherRun = await invokeRoute(route, {
      method: "POST",
      path: `/api/bursts/${proposed.burstId}/run`,
      auth: sessionAuth("finance"),
    });
    expect(otherRun.status).toBe(403);

    // Admin confirming/running shop's burst keeps sessionRole narrowed to "shop".
    const adminRun = await invokeRoute(route, {
      method: "POST",
      path: `/api/bursts/${proposed.burstId}/run`,
      auth: adminLoopbackAuth,
    });
    expect(adminRun.status).toBe(200);
    expect(host.sessionRole(proposed.burstId)).toBe("shop");
    expect(startedTurns.length).toBeGreaterThan(0);
    expect(startedTurns.every((t) => t.sessionRole === "shop")).toBe(true);

    // Shop can retry its own failed burst and keeps sessionRole === "shop".
    const beforeRetry = startedTurns.length;
    const shopRetry = await invokeRoute(route, {
      method: "POST",
      path: `/api/bursts/${proposed.burstId}/retry`,
      auth: sessionAuth("shop"),
    });
    expect(shopRetry.status).toBe(200);
    expect(startedTurns.slice(beforeRetry).every((t) => t.sessionRole === "shop")).toBe(true);
  });
});

// ============================================================================
// HIGH-3: Script-approval routine confirmation preserves createdByRole
// ============================================================================
describe("HIGH-3: pending script-approval routine card stamps createdByRole on confirmation", () => {
  it("stamps createdByRole when a role-proposed script routine card is confirmed by admin or the same role, and blocks conflicting roles", async () => {
    const dir = makeTempDir("rbac-routine-script-");
    const store = new Store(() => SONNET);
    const bot = store.createBot({ name: "ShopBot" });
    const routines = new RoutineManager({
      file: join(dir, "routines.json"),
      botState: () => "ready",
      createTask: () => ({ threadId: bot.threadId }),
      startTurn: async () => {},
      interruptTurn: async () => {},
    });
    cleanups.push(() => routines.close());

    const service = new RoutineRequestService({
      store,
      routines,
      autoApply: () => null, // not full-access -> script routine waits on confirmation card
    });

    const submitted = await service.submit({
      botId: bot.id,
      threadId: bot.threadId,
      proposedByRole: "shop",
      proposal: {
        action: "create",
        routine: {
          name: "Shop Stock Script",
          instructions: "Check stock levels",
          schedule: { type: "interval", everyMinutes: 60 },
          runOn: "maus",
          script: { code: "return null;" },
        },
      },
    });
    expect(submitted.state).toBe("pending");

    // Conflicting role ("finance") is refused with 403 and card stays open.
    const conflict = service.resolve({
      botId: bot.id,
      threadId: bot.threadId,
      requestId: submitted.requestId,
      behavior: "allow",
      callerRole: "finance",
    });
    expect(conflict).toMatchObject({ claimed: true, state: "invalid", status: 403 });

    // Admin confirming shop's pending script card narrows to "shop" and stamps createdByRole.
    const approved = service.resolve({
      botId: bot.id,
      threadId: bot.threadId,
      requestId: submitted.requestId,
      behavior: "allow",
      callerRole: "admin",
    });
    expect(approved).toMatchObject({ claimed: true, state: "applied", action: "create" });
    if (approved.state !== "applied") throw new Error("expected applied");
    const created = routines.listRoutines().find((r) => r.id === approved.resultId);
    expect(created?.createdByRole).toBe("shop");

    // Pending script update on an admin-owned routine cannot be confirmed by a restricted role.
    const adminRoutine = routines.create({
      name: "Admin Script Routine",
      prompt: "Run admin job",
      botId: bot.id,
      runOn: "maus",
      enabled: true,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() },
      durationMinutes: 15,
    });
    const pendingUpdate = await service.submit({
      botId: bot.id,
      threadId: bot.threadId,
      proposal: {
        action: "update",
        routineId: adminRoutine.id,
        changes: {
          script: { code: "return 'updated';" },
        },
      },
    });
    expect(pendingUpdate.state).toBe("pending");

    const shopUpdateDenied = service.resolve({
      botId: bot.id,
      threadId: bot.threadId,
      requestId: pendingUpdate.requestId,
      behavior: "allow",
      callerRole: "shop",
    });
    expect(shopUpdateDenied).toMatchObject({ claimed: true, state: "invalid", status: 403 });
  });
});

// ============================================================================
// HIGH-4 + MEDIUM-2 + MEDIUM-4: bot-link & remote validate post-restart sessionRole
// and non-shadowing of allowed local bots
// ============================================================================
describe("HIGH-4 / MEDIUM-2 / MEDIUM-4: post-restart parent.sessionRole validation & local-bot non-shadowing", () => {
  it("bot-link host.validate passes parent.sessionRole to peerAllowed so post-restart handoffs stay blocked when live thread map is empty", () => {
    const dir = makeTempDir("rbac-link-restart-");
    const SELF_ID = "11111111-1111-4111-8111-111111111111";
    const FAR_ID = "22222222-2222-4222-8222-222222222222";
    const farKey = peerKey(FAR_ID);
    const blockedLinkedId = linkedId(farKey, "far-secret");

    writeFileSync(
      join(dir, "bot-link.json"),
      JSON.stringify({
        v: 2,
        role: "dialer",
        self: { id: SELF_ID, name: "Local" },
        origin: "https://cloud.example.test",
        token: "t".repeat(24),
        peers: {
          [farKey]: {
            place: { id: FAR_ID, name: "RemoteCloud" },
            bots: [{ id: "far-secret", name: "FarSecret" }],
            seenAt: 1,
          },
        },
        threads: {},
        work: {},
      }),
    );

    const peerAllowedSpy = vi.fn((_from: string, targetId: string, _threadId?: string, sessionRole?: string) => {
      // Simulate post-restart: live thread map is empty; only explicit sessionRole restricts peers.
      if (!sessionRole) return true;
      return targetId !== blockedLinkedId;
    });

    const link = createBotLink({
      dataDir: dir,
      environmentId: SELF_ID,
      coordinator: () => ({ enqueue: vi.fn(), node: vi.fn(), status: vi.fn(), active: vi.fn(() => []) }) as unknown as Coordinator,
      bots: () => [{ id: "bot-shop", name: "ShopBot" }],
      bot: () => ({ id: "bot-shop", name: "ShopBot" }),
      level: () => "full",
      openThread: () => undefined,
      hasThread: () => false,
      personName: () => undefined,
      sentRow: vi.fn(),
      resultRow: vi.fn(),
      kick: vi.fn(),
      peerAllowed: peerAllowedSpy,
      log: () => {},
    });
    cleanups.push(() => link.close());

    const innerHost = {
      validate: vi.fn(() => undefined),
      busy: vi.fn(() => false),
      run: vi.fn(async () => ({ ok: true, text: "" })),
      report: vi.fn(),
      names: vi.fn(() => ({ requester: "ShopBot", assignee: "FarSecret" })),
      park: vi.fn(),
      levelOf: vi.fn(() => ({ level: "full" as const })),
      chiefOf: vi.fn(() => false),
    } as unknown as CoordinatorHost;

    const wrapped = link.host(innerHost);
    const parent = { id: "root-1", rootId: "root-1", botId: "bot-shop", threadId: "thr-shop", sessionRole: "shop" } as HandoffView;
    const child = { id: "child-1", rootId: "root-1", parentId: "root-1", botId: blockedLinkedId, threadId: `${blockedLinkedId}:thr-shop`, status: "queued" } as HandoffView;

    expect(wrapped.validate(child, parent)).toBe("That teammate is not reachable in this role.");
    expect(peerAllowedSpy).toHaveBeenCalledWith("bot-shop", blockedLinkedId, "thr-shop", "shop");
  });

  it("remote-teammate-handoff host.validate passes parent.sessionRole to peerAllowed post-restart", () => {
    const dir = makeTempDir("rbac-remote-restart-");
    const blocked: RemoteTeammate = {
      id: "bbbb2222-2222-4222-8222-222222222222",
      name: "RemoteSecret",
      base: "https://remote.example.test",
      botId: "remote-secret-bot",
      key: "bak_testsecretkey0000000",
      createdAt: 1,
    };
    const blockedId = remoteBotId(blocked.id);
    const peerAllowedSpy = vi.fn((_from: string, targetId: string, _threadId?: string, sessionRole?: string) => {
      if (!sessionRole) return true;
      return targetId !== blockedId;
    });

    const handoff = createRemoteHandoff({
      teammates: { list: () => [blocked], get: (id) => (id === blocked.id ? blocked : undefined) },
      coordinator: () => ({ enqueue: vi.fn(), node: vi.fn(), status: vi.fn() }) as unknown as Coordinator,
      localBots: () => [{ id: "bot-shop", name: "ShopBot" }],
      botName: () => "ShopBot",
      outside: () => undefined,
      peerAllowed: peerAllowedSpy,
      file: join(dir, "remote-work.json"),
      log: () => {},
    });

    const innerHost = {
      validate: vi.fn(() => undefined),
      busy: vi.fn(() => false),
      run: vi.fn(async () => ({ ok: true, text: "" })),
      report: vi.fn(),
      names: vi.fn(() => ({ requester: "ShopBot", assignee: "RemoteSecret" })),
      park: vi.fn(),
      levelOf: vi.fn(() => ({ level: "full" as const })),
      chiefOf: vi.fn(() => false),
    } as unknown as CoordinatorHost;

    const wrapped = handoff.host(innerHost);
    const parent = { id: "root-1", rootId: "root-1", botId: "bot-shop", threadId: "thr-shop", sessionRole: "shop" } as HandoffView;
    const child = { id: "child-1", rootId: "root-1", parentId: "root-1", botId: blockedId, threadId: `${blockedId}:thr-shop`, status: "queued" } as HandoffView;

    expect(wrapped.validate(child, parent)).toBe("That teammate is not reachable in this role.");
    expect(peerAllowedSpy).toHaveBeenCalledWith("bot-shop", blockedId, "thr-shop", "shop");
  });

  it("bot-link coordinate does not let a disallowed remote bot shadow an allowed local bot with the same name", async () => {
    const dir = makeTempDir("rbac-link-shadow-");
    const SELF_ID = "11111111-1111-4111-8111-111111111111";
    const FAR_ID = "22222222-2222-4222-8222-222222222222";
    const farKey = peerKey(FAR_ID);
    const blockedLinkedId = linkedId(farKey, "far-helper");

    writeFileSync(
      join(dir, "bot-link.json"),
      JSON.stringify({
        v: 2,
        role: "dialer",
        self: { id: SELF_ID, name: "Local" },
        origin: "https://cloud.example.test",
        token: "t".repeat(24),
        peers: {
          [farKey]: {
            place: { id: FAR_ID, name: "RemoteCloud" },
            bots: [{ id: "far-helper", name: "Helper" }],
            seenAt: 1,
          },
        },
        threads: {},
        work: {},
      }),
    );

    const enqueue = vi.fn();
    const link = createBotLink({
      dataDir: dir,
      environmentId: SELF_ID,
      coordinator: () => ({ enqueue, node: vi.fn(), status: vi.fn(), active: vi.fn(() => []) }) as unknown as Coordinator,
      bots: () => [
        { id: "bot-shop", name: "ShopBot" },
        { id: "bot-local-helper", name: "Helper" },
      ],
      bot: (id) => (id === "bot-shop" ? { id: "bot-shop", name: "ShopBot" } : id === "bot-local-helper" ? { id: "bot-local-helper", name: "Helper" } : undefined),
      level: () => "full",
      openThread: () => undefined,
      hasThread: () => false,
      personName: () => undefined,
      sentRow: vi.fn(),
      resultRow: vi.fn(),
      kick: vi.fn(),
      peerAllowed: (_from, targetId) => targetId === "bot-local-helper" && targetId !== blockedLinkedId,
      log: () => {},
    });
    cleanups.push(() => link.close());

    const local = vi.fn(async (call: CoordinateBotsCall) => ({
      status: 200,
      body: { receipts: [{ botId: "bot-local-helper", outcome: "queued" }], message: `local:${call.botIds.join(",")}` },
    }));

    const res = await link.coordinate(
      {
        botIds: ["Helper"],
        message: "Help me locally",
        rework: false,
        thread: "standing",
        reply: "resume",
        consult: false,
      },
      {
        sender: { id: "bot-shop", name: "ShopBot" },
        address: { botId: "bot-shop", threadId: "thr-shop" },
        generation: "gen-1",
        external: false,
        handed: vi.fn(),
      },
      local,
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(local).toHaveBeenCalledOnce();
    expect(res).toEqual({
      status: 200,
      body: { receipts: [{ botId: "bot-local-helper", outcome: "queued" }], message: "local:Helper" },
    });
  });
});

// ============================================================================
// MEDIUM-3: POST /api/bots/:id/interrupt routine-run ownership
// ============================================================================
describe("MEDIUM-3: /api/bots/:id/interrupt routine-run role ownership enforcement", () => {
  it("refuses restricted caller (403) from canceling an admin-owned active routine run without calling cancelRun", async () => {
    const store = new Store(() => SONNET);
    const bot = store.createBot({ name: "SharedBot" });
    const cancelRun = vi.fn(async () => null);
    const revokeCaps = vi.fn();
    const activeRun = {
      id: "run-admin-1",
      routineId: "routine-admin-1",
      botId: bot.id,
      threadId: "thr-routine-admin",
      status: "running",
    } as unknown as RoutineRun;

    const deps: Partial<BotMessageRouteDeps> = {
      store,
      registry: { get: () => null },
      routines: () => ({
        activeBotRunForBot: (id: string) => (id === bot.id ? activeRun : null),
        listRoutines: () => [{ id: "routine-admin-1", botId: bot.id }],
        cancelRun,
      }) as unknown as RoutineManager,
      handoffs: { current: () => undefined, steered: vi.fn() },
      liveTurn: () => undefined,
      phoneSecretSubmissions: { hasThread: () => false },
      directTurnDispatchClaims: { get: () => undefined },
      groupSpeakers: new Map(),
      desktopManaged: true,
      cloudHome: false,
      botForThread: () => bot,
      activeGroupTurnForBot: () => null,
      cancelDirectTurnDispatch: vi.fn(),
      revokeInternalCapabilitiesForThread: revokeCaps,
      messageSender: () => undefined,
    };
    const route = createBotMessageRoutes(deps as BotMessageRouteDeps);

    const denied = await invokeRoute(route, {
      method: "POST",
      path: `/api/bots/${bot.id}/interrupt`,
      auth: sessionAuth("shop"),
      body: {},
    });

    expect(denied).toEqual({
      status: 403,
      body: { error: "Cannot interrupt a routine run owned by another role." },
    });
    expect(cancelRun).not.toHaveBeenCalled();
    expect(revokeCaps).not.toHaveBeenCalled();
  });

  it("allows restricted caller to cancel an active routine run owned by its own role", async () => {
    const store = new Store(() => SONNET);
    const bot = store.createBot({ name: "SharedBot" });
    const cancelRun = vi.fn(async () => null);
    const activeRun = {
      id: "run-shop-1",
      routineId: "routine-shop-1",
      botId: bot.id,
      threadId: "thr-routine-shop",
      status: "running",
      sessionRole: "shop",
    } as unknown as RoutineRun;

    const deps: Partial<BotMessageRouteDeps> = {
      store,
      registry: { get: () => null },
      routines: () => ({
        activeBotRunForBot: (id: string) => (id === bot.id ? activeRun : null),
        listRoutines: () => [{ id: "routine-shop-1", botId: bot.id, createdByRole: "shop" }],
        cancelRun,
      }) as unknown as RoutineManager,
      handoffs: { current: () => undefined, steered: vi.fn() },
      liveTurn: () => undefined,
      phoneSecretSubmissions: { hasThread: () => false },
      directTurnDispatchClaims: { get: () => undefined },
      groupSpeakers: new Map(),
      desktopManaged: true,
      cloudHome: false,
      botForThread: () => bot,
      activeGroupTurnForBot: () => null,
      cancelDirectTurnDispatch: vi.fn(),
      revokeInternalCapabilitiesForThread: vi.fn(),
      messageSender: () => undefined,
    };
    const route = createBotMessageRoutes(deps as BotMessageRouteDeps);

    const allowed = await invokeRoute(route, {
      method: "POST",
      path: `/api/bots/${bot.id}/interrupt`,
      auth: sessionAuth("shop"),
      body: {},
    });

    expect(allowed).toEqual({ status: 200, body: { ok: true } });
    expect(cancelRun).toHaveBeenCalledWith("run-shop-1");
  });
});
