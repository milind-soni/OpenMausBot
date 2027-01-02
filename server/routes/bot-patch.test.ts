// The relocation guard's scan is the only VPS call this route makes; the mocked scan stands in for SSH
// and lets each test mutate the store mid-scan deterministically.
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectorScopes } from "../../shared/connector-scopes.ts";
import type { WireBot } from "../../shared/wire.ts";
import { VPS_BOT_ALIAS_CHANGE_ERROR, VPS_BOT_ALIAS_LIFECYCLE_ERROR, VPS_BOT_ALIAS_RESOURCES_ERROR } from "../cloud-backend.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import type { ModelSelection, ProviderInstance } from "../contracts.ts";
import type { RequestAuth } from "../request-auth.ts";
import { BOTS_FILE } from "../registry-store.ts";
import { Store, type BotRecord } from "../store.ts";
import * as vps from "../vps-computer.ts";
import type { ManagedVpsInventory } from "../vps-computer.ts";
import { stillHeldUnread } from "../host/room-reads.ts";
import { createBotPatchRoutes, type BotPatchRouteDeps } from "./bot-patch.ts";
import { PASS, type RouteContext } from "./table.ts";

vi.mock("../vps-computer.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../vps-computer.ts")>();
  return { ...actual, listManagedVpsComputers: vi.fn(), vpsLifecycleBusy: vi.fn() };
});

const scan = vi.mocked(vps.listManagedVpsComputers);
const lifecycleBusy = vi.mocked(vps.vpsLifecycleBusy);
const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };

const emptyInventory = (): ManagedVpsInventory => ({
  configured: true,
  available: true,
  vpsAliases: ["production-vps"],
  problem: null,
  instances: [],
});

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  scan.mockReset();
  scan.mockResolvedValue(emptyInventory());
  lifecycleBusy.mockReset();
  lifecycleBusy.mockReturnValue(false);
});

function fixture(extra: Partial<BotPatchRouteDeps> = {}) {
  const store = new Store(() => sonnet);
  const bot = store.createBot({ name: "Scout" });
  const cfg = { vps: { sshAlias: "production-vps" } } as AppConfig;
  const activeVpsThreads = new Set<string>();
  const privateThreads = new Set<string>();
  // Only what a vpsAlias patch touches; any other dependency is absent, and a route that reached for one would throw.
  const deps = {
    store,
    cfg,
    requestedTaskBot: () => null,
    activeVpsThreads,
    wireBot: (record: BotRecord) => record as unknown as WireBot,
    broadcast: () => {},
    sharingChange: () => () => {},
    assertTeamComputerChangeIdle: () => {},
    routines: () => null,
    // A member's session may chat with this bot: the level that still can't move it or change what it may do.
    levelOf: () => "chat",
    mainThreadTasks: (botId: string) => store.tasks(botId).filter((task) => !privateThreads.has(task.threadId)),
    activeGroupTurnForBot: () => null,
    groupTurnsForBot: () => [],
    ...extra,
  } as unknown as BotPatchRouteDeps;
  const handler = createBotPatchRoutes(deps);
  const patch = async (botId: string, body: Record<string, unknown>, as: { auth?: RequestAuth; headers?: Record<string, string> } = {}) => {
    const sent: Array<{ status: number; body: any }> = [];
    const out = await handler({
      req: { headers: as.headers ?? {} } as unknown as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL(`http://localhost/api/bots/${botId}`),
      path: `/api/bots/${botId}`,
      method: "PATCH",
      auth: as.auth ?? ({ kind: "loopback", scopes: ["admin"] } as RequestAuth),
      json: ((_res: ServerResponse, status: number, response: unknown) => {
        sent.push({ status, body: response });
      }) as RouteContext["json"],
      readBody: (async () => body) as RouteContext["readBody"],
    });
    expect(out).not.toBe(PASS);
    expect(sent).toHaveLength(1);
    return sent[0]!;
  };
  return { store, bot, activeVpsThreads, privateThreads, patch };
}

describe("PATCH app permissions", () => {
  const key = "app-tool:GOOGLEDRIVE_DOWNLOAD_FILE";

  it.each([{}, { soul: "New instructions" }])("does not restore a grant revoked during interruption (%j)", async (profile) => {
    const { store, bot, patch } = fixture({
      interruptAllDirectThreads: async () => { store.patchBot(bot.id, { alwaysAllow: [] }); },
      routines: () => ({ activeBotRunForBot: () => null }),
    } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { computer: "local", alwaysAllow: [key] });
    const result = await patch(bot.id, { ...profile, computer: "off", alwaysAllow: [key] });
    expect(result.status).toBe(409);
    expect(store.bot(bot.id)?.alwaysAllow).toEqual([]);
  });

  it("allows retention and removal but not adding the grant back", async () => {
    const { store, bot, patch } = fixture();
    store.patchBot(bot.id, { alwaysAllow: [key] });
    expect((await patch(bot.id, { alwaysAllow: [key] })).status).toBe(200);
    expect((await patch(bot.id, { alwaysAllow: [] })).status).toBe(200);
    expect((await patch(bot.id, { alwaysAllow: [key] })).status).toBe(409);
    expect(store.bot(bot.id)?.alwaysAllow).toEqual([]);
  });
});

describe("PATCH /api/bots/:id memory model", () => {
  it("saves a model from the bot's OpenRouter connection and restores Automatic on null", async () => {
    const memoryModel = { instanceId: "router", model: "vendor/memory" };
    const provider = { openRouter: true, enabled: true, models: { options: [{ id: memoryModel.model }] } } as ProviderInstance;
    const { store, bot, patch } = fixture({ registry: { get: () => provider } });
    const chatModel = { instanceId: "router", model: "vendor/chat" };
    store.patchBot(bot.id, { modelSelection: chatModel });

    expect((await patch(bot.id, { memoryModel: { ...memoryModel, instanceId: "other" } })).status).toBe(400);
    expect((await patch(bot.id, { memoryModel: { ...memoryModel, model: "vendor/unknown" } })).status).toBe(400);
    expect((await patch(bot.id, { memoryModel: { ...memoryModel, model: "vendor/unknown" } }, { headers: { "x-openmausbot-companion": "1" } })).status).toBe(400);
    expect(await patch(bot.id, { memoryModel }, { headers: { "x-openmausbot-companion": "1" } })).toMatchObject({ status: 200, body: { bot: { modelSelection: chatModel, memoryModel } } });
    expect(new Store(() => sonnet).bot(bot.id)?.memoryModel).toEqual(memoryModel);
    expect((await patch(bot.id, { memoryModel: null })).status).toBe(200);
    expect(new Store(() => sonnet).bot(bot.id)?.memoryModel).toBeUndefined();
  });
});

describe("PATCH /api/bots/:id starter cards", () => {
  const cards = [{ title: " What's pending? ", hint: "  ", start: "What's pending?" }, { title: "Show the list", hint: "Open tasks", start: "Show the list " }];
  const tidied = [{ title: "What's pending?", start: "What's pending?" }, { title: "Show the list", start: "Show the list", hint: "Open tasks" }];

  it("saves a bot's own cards tidied, and they are still there after a restart; an empty list and null take them away", async () => {
    const { bot, patch } = fixture();
    expect(await patch(bot.id, { starters: cards })).toMatchObject({ status: 200, body: { bot: { starters: tidied } } });
    expect(new Store(() => sonnet).bot(bot.id)?.starters).toEqual(tidied);
    expect(readFileSync(BOTS_FILE, "utf8")).toContain('"starters"');

    expect(await patch(bot.id, { starters: [] })).toMatchObject({ status: 200, body: { bot: {} } });
    expect((await patch(bot.id, { starters: [] })).body.bot.starters).toBeUndefined();
    expect(new Store(() => sonnet).bot(bot.id)?.starters).toBeUndefined();

    expect((await patch(bot.id, { starters: cards })).status).toBe(200);
    expect((await patch(bot.id, { starters: null })).body.bot.starters).toBeUndefined();
    expect(new Store(() => sonnet).bot(bot.id)?.starters).toBeUndefined();
    expect(readFileSync(BOTS_FILE, "utf8")).not.toContain("starters");
  });

  it("refuses what a card cannot hold, and the bot keeps the cards it had", async () => {
    const { bot, patch } = fixture();
    expect((await patch(bot.id, { starters: cards })).status).toBe(200);
    const five = Array.from({ length: 5 }, (_, index) => ({ title: `Card ${index}`, start: "Go" }));
    expect(await patch(bot.id, { starters: five })).toMatchObject({ status: 400, body: { error: "a bot brings at most 4 cards" } });
    expect(await patch(bot.id, { starters: [{ title: "Two\nlines", start: "Go" }] })).toMatchObject({ status: 400, body: { error: "a starter's title must fit on one line" } });
    expect(await patch(bot.id, { starters: [{ title: "One", start: "Go", text: "old key" }] })).toMatchObject({ status: 400, body: { error: 'Unrecognized key: "text"' } });
    expect(new Store(() => sonnet).bot(bot.id)?.starters).toEqual(tidied);
  });
});

describe("PATCH /api/bots/:id task routing", () => {
  const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: { sessionModelSwitch: "in-session" } } } as unknown as ProviderInstance;
  const chosen = (raw: unknown): { ok: true; selection: ModelSelection } => {
    const row = raw as ModelSelection;
    return { ok: true, selection: { instanceId: row.instanceId, model: row.model } };
  };

  it("stores Auto off, follows again on null, and clears one tier without dropping the others", async () => {
    const { store, bot, patch } = fixture({
      registry: { get: (id: string) => id === "claude" ? claude : null },
      checkedModelSelection: chosen,
      supportsApprovalMode: () => true,
      engineSwitchNeedsAsk: () => false,
    } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { modelSelection: sonnet });

    expect((await patch(bot.id, { taskRouting: false })).status).toBe(200);
    expect(store.bot(bot.id)?.taskRouting).toBe(false);
    expect((await patch(bot.id, { taskRouting: null })).status).toBe(200);
    expect(store.bot(bot.id)?.taskRouting).toBeUndefined();

    expect((await patch(bot.id, { taskRoutingTiers: { free: { instanceId: "claude", model: "haiku", extra: true }, daily: { instanceId: "claude", model: "sonnet" } } })).status).toBe(200);
    expect(store.bot(bot.id)?.taskRoutingTiers?.free).toEqual({ instanceId: "claude", model: "haiku" });
    expect((await patch(bot.id, { taskRoutingTiers: { free: false } })).status).toBe(200);
    expect(store.bot(bot.id)?.taskRoutingTiers).toEqual({ free: false, daily: { instanceId: "claude", model: "sonnet" } });
    expect((await patch(bot.id, { taskRoutingTiers: { free: null } })).status).toBe(200);
    expect(store.bot(bot.id)?.taskRoutingTiers).toEqual({ daily: { instanceId: "claude", model: "sonnet" } });
  });

  it("clears one tier when an unchanged tier uses a disabled engine", async () => {
    const disabled = { instanceId: "gone", driverKind: "claudeAgent", enabled: false, adapter: { capabilities: { sessionModelSwitch: "in-session" } } } as unknown as ProviderInstance;
    const { store, bot, patch } = fixture({
      registry: { get: (id: string) => id === "claude" ? claude : id === "gone" ? disabled : null },
      checkedModelSelection: chosen,
      supportsApprovalMode: () => true,
      engineSwitchNeedsAsk: () => false,
    } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { modelSelection: sonnet, taskRoutingTiers: { free: { instanceId: "claude", model: "haiku" }, daily: { instanceId: "gone", model: "old" } } });
    expect((await patch(bot.id, { taskRoutingTiers: { free: null } })).status).toBe(200);
    expect(store.bot(bot.id)?.taskRoutingTiers).toEqual({ daily: { instanceId: "gone", model: "old" } });
    // Settings sends every tier back with the one that changed.
    expect((await patch(bot.id, { taskRoutingTiers: { free: false, daily: { instanceId: "gone", model: "old" } } })).status).toBe(200);
    expect(store.bot(bot.id)?.taskRoutingTiers).toEqual({ free: false, daily: { instanceId: "gone", model: "old" } });
    expect((await patch(bot.id, { taskRoutingTiers: { daily: { instanceId: "gone", model: "other" } } })).status).toBe(400);
  });
});

describe("PATCH /api/bots/:id image model", () => {
  const chosen = (raw: unknown): { ok: true; selection: ModelSelection } => {
    const row = raw as ModelSelection;
    return { ok: true, selection: { instanceId: row.instanceId, model: row.model } };
  };

  it("saves an image-capable model and clears it with null", async () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: { images: true, nativeImageInput: true } } } as unknown as ProviderInstance;
    const codex = { instanceId: "codex", driverKind: "codex", enabled: true, adapter: { capabilities: { images: true, nativeImageInput: true } } } as unknown as ProviderInstance;
    const { store, bot, patch } = fixture({
      registry: { get: (id: string) => id === "claude" ? claude : id === "codex" ? codex : null },
      checkedModelSelection: chosen,
      supportsApprovalMode: () => true,
    } as unknown as Partial<BotPatchRouteDeps>);

    const saved = await patch(bot.id, { imageModelSelection: { instanceId: "codex", model: "gpt-6" } });
    expect(saved.status).toBe(200);
    expect(store.bot(bot.id)?.imageModelSelection).toEqual({ instanceId: "codex", model: "gpt-6" });

    expect((await patch(bot.id, { imageModelSelection: null })).status).toBe(200);
    expect(store.bot(bot.id)?.imageModelSelection).toBeUndefined();
  });

  it("rejects a text-only model on an engine that accepts images", async () => {
    const instance = {
      driverKind: "openai-compat", adapter: { capabilities: { images: true, nativeImageInput: true } },
      models: { options: [{ id: "text", local: { vision: false } }, { id: "other" }] },
    };
    const { bot, patch, store } = fixture({
      registry: { get: () => instance }, checkedModelSelection: chosen, supportsApprovalMode: () => true,
    } as unknown as Partial<BotPatchRouteDeps>);
    expect(await patch(bot.id, { imageModelSelection: { instanceId: "local", model: "text" } }))
      .toEqual({ status: 400, body: { error: "This AI cannot receive images." } });
    expect(store.bot(bot.id)?.imageModelSelection).toBeUndefined();
  });

  it("refuses an engine that never receives images", async () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: { images: true, nativeImageInput: true } } } as unknown as ProviderInstance;
    const textOnly = { instanceId: "text", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: { images: true } } } as unknown as ProviderInstance;
    const { store, bot, patch } = fixture({
      registry: { get: (id: string) => id === "claude" ? claude : id === "text" ? textOnly : null },
      checkedModelSelection: chosen,
      supportsApprovalMode: () => true,
    } as unknown as Partial<BotPatchRouteDeps>);

    expect(await patch(bot.id, { imageModelSelection: { instanceId: "text", model: "claude-sonnet-5" } }))
      .toEqual({ status: 400, body: { error: "This AI cannot receive images." } });
    expect(store.bot(bot.id)?.imageModelSelection).toBeUndefined();
  });

  it("reuses the backup compatibility rule for workspace and tools", async () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: { images: true, nativeImageInput: true, composioMcp: true } } } as unknown as ProviderInstance;
    const openai = { instanceId: "openai", driverKind: "openai-compat", enabled: true, adapter: { capabilities: { images: true, nativeImageInput: true } } } as unknown as ProviderInstance;
    const { bot, patch } = fixture({
      registry: { get: (id: string) => id === "claude" ? claude : id === "openai" ? openai : null },
      checkedModelSelection: chosen,
      supportsApprovalMode: () => true,
    } as unknown as Partial<BotPatchRouteDeps>);

    expect(await patch(bot.id, { imageModelSelection: { instanceId: "openai", model: "gpt-5" } }))
      .toEqual({ status: 400, body: { error: "This backup can't continue work in the same project folder (chat-only model)." } });
  });

  it("refuses an image engine that cannot hold the bot's approval level", async () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: { images: true, nativeImageInput: true } } } as unknown as ProviderInstance;
    const codex = { instanceId: "codex", driverKind: "codex", enabled: true, adapter: { capabilities: { images: true, nativeImageInput: true } } } as unknown as ProviderInstance;
    const { bot, patch } = fixture({
      registry: { get: (id: string) => id === "claude" ? claude : id === "codex" ? codex : null },
      checkedModelSelection: chosen,
      supportsApprovalMode: () => false,
    } as unknown as Partial<BotPatchRouteDeps>);

    expect(await patch(bot.id, { imageModelSelection: { instanceId: "codex", model: "gpt-6" } }))
      .toEqual({ status: 400, body: { error: "This image AI does not support this bot's approval level." } });
  });

  it("stores nothing when the image model is the main one", async () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: { images: true, nativeImageInput: true } } } as unknown as ProviderInstance;
    const { store, bot, patch } = fixture({
      registry: { get: () => claude },
      checkedModelSelection: chosen,
      supportsApprovalMode: () => true,
    } as unknown as Partial<BotPatchRouteDeps>);

    expect((await patch(bot.id, { imageModelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
    expect(store.bot(bot.id)?.imageModelSelection).toBeUndefined();
  });
});

describe("PATCH /api/bots/:id vpsAlias relocation guard", () => {
  it("skips the guard when pinning a bot to the host it already uses", async () => {
    const { bot, patch } = fixture();

    const pinned = await patch(bot.id, { vpsAlias: "production-vps" });

    expect(pinned.status).toBe(200);
    expect(pinned.body.bot.vpsAlias).toBe("production-vps");
    expect(scan).not.toHaveBeenCalled();
  });

  it("skips the guard when clearing an override equal to the default", async () => {
    const { store, bot, patch } = fixture();
    store.patchBot(bot.id, { vpsAlias: "production-vps" });

    const cleared = await patch(bot.id, { vpsAlias: null });

    expect(cleared.status).toBe(200);
    expect(cleared.body.bot.vpsAlias).toBeUndefined();
    expect(scan).not.toHaveBeenCalled();
  });

  it("still scans a real move and refuses a busy bot before scanning", async () => {
    const { store, bot, patch } = fixture();

    const moved = await patch(bot.id, { vpsAlias: "gamma-vps" });

    expect(moved.status).toBe(200);
    expect(moved.body.bot.vpsAlias).toBe("gamma-vps");
    expect(moved.body.notice).toBeUndefined();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan.mock.calls[0]?.[0]).toEqual({ vps: { sshAlias: "production-vps" } });

    store.patchBot(bot.id, { busy: true });
    const refused = await patch(bot.id, { vpsAlias: "delta-vps" });

    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe(VPS_BOT_ALIAS_CHANGE_ERROR);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(store.bot(bot.id)?.vpsAlias).toBe("gamma-vps");
  });

  it("moves a bot off a server that cannot be reached, and says what may be left there", async () => {
    const { store, bot, patch } = fixture();
    scan.mockResolvedValue({
      ...emptyInventory(),
      available: false,
      problem: "Docker over SSH could not list managed computers on production-vps: ssh: Could not resolve hostname production-vps",
    });

    const moved = await patch(bot.id, { vpsAlias: "gamma-vps" });

    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(store.bot(bot.id)?.vpsAlias).toBe("gamma-vps");
    expect(moved.body.notice).toContain("production-vps could not be reached");
    expect(moved.body.notice).toContain(`docker -H ssh://production-vps rm -f ${vps.vpsContainerName(bot.id)}`);
  });

  it("never lets a member's session choose a bot's server; the owner's paired phone may", async () => {
    const { store, bot, patch } = fixture();
    const member = { kind: "session", via: "bearer", scopes: ["client"], session: { id: "s", label: "Laptop", scopes: ["client"] } } as unknown as RequestAuth;

    const fromMember = await patch(bot.id, { vpsAlias: "gamma-vps" }, { auth: member });

    expect(fromMember.status).toBe(403);
    expect(fromMember.body.error).toMatch(/not "vpsAlias"/);
    expect(scan).not.toHaveBeenCalled();
    expect(store.bot(bot.id)?.vpsAlias).toBeUndefined();

    const fromPhone = await patch(bot.id, { vpsAlias: "gamma-vps" }, { headers: { "x-openmausbot-companion": "1" } });
    expect(fromPhone.body.error ?? "").not.toMatch(/^Set on the computer: /);
  });

  it("still refuses the move while the bot's computer lives on the old server", async () => {
    const { bot, patch } = fixture();
    scan.mockResolvedValue({
      ...emptyInventory(),
      instances: [{
        name: vps.vpsContainerName(bot.id),
        state: "running",
        vpsAlias: "production-vps",
        ownerBotId: bot.id,
        ownerName: bot.name,
        orphaned: false,
        inUse: false,
      }],
    });

    const blocked = await patch(bot.id, { vpsAlias: "gamma-vps" });

    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe(VPS_BOT_ALIAS_RESOURCES_ERROR);
  });

  it("refuses while a VPS computer action is still running, before or during the scan", async () => {
    const { store, bot, patch } = fixture();
    lifecycleBusy.mockReturnValue(true);

    const before = await patch(bot.id, { vpsAlias: "gamma-vps" });

    expect(before.status).toBe(409);
    expect(before.body.error).toBe(VPS_BOT_ALIAS_LIFECYCLE_ERROR);
    expect(scan).not.toHaveBeenCalled();

    lifecycleBusy.mockReturnValue(false);
    scan.mockImplementation(async () => {
      lifecycleBusy.mockReturnValue(true);
      return emptyInventory();
    });
    const during = await patch(bot.id, { vpsAlias: "gamma-vps" });

    expect(during.status).toBe(409);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(store.bot(bot.id)?.vpsAlias).toBeUndefined();
  });

  it("rescans when the stored alias changes mid-scan", async () => {
    const { store, bot, patch } = fixture();
    scan.mockImplementationOnce(async () => {
      store.patchBot(bot.id, { vpsAlias: "delta-vps" });
      return emptyInventory();
    });

    const moved = await patch(bot.id, { vpsAlias: "gamma-vps" });

    expect(moved.status).toBe(200);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(store.bot(bot.id)?.vpsAlias).toBe("gamma-vps");
  });

  it("refuses when a turn starts mid-scan and keeps the stored alias", async () => {
    const { store, bot, activeVpsThreads, patch } = fixture();
    scan.mockImplementationOnce(async () => {
      store.patchBot(bot.id, { busy: true });
      activeVpsThreads.add(bot.id);
      return emptyInventory();
    });

    const refused = await patch(bot.id, { vpsAlias: "gamma-vps" });

    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe(VPS_BOT_ALIAS_CHANGE_ERROR);
    expect(store.bot(bot.id)?.vpsAlias).toBeUndefined();
  });

  it("gives up after three unstable attempts", async () => {
    const { store, bot, patch } = fixture();
    let flip = false;
    scan.mockImplementation(async () => {
      flip = !flip;
      store.patchBot(bot.id, { vpsAlias: flip ? "delta-vps" : "epsilon-vps" });
      return emptyInventory();
    });

    const refused = await patch(bot.id, { vpsAlias: "gamma-vps" });

    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe(VPS_BOT_ALIAS_CHANGE_ERROR);
    expect(scan).toHaveBeenCalledTimes(3);
  });

  it("notifies vpsServerSwitched only when a committed patch changes the resolved SSH alias", async () => {
    const switched: Array<string | undefined> = [];
    const { store, bot, patch } = fixture({
      vpsServerSwitched: (updated) => { switched.push(updated.vpsAlias); },
    });

    expect((await patch(bot.id, { vpsAlias: "production-vps" })).status).toBe(200);
    expect((await patch(bot.id, { vpsAlias: null })).status).toBe(200);
    expect(switched).toEqual([]);

    expect((await patch(bot.id, { vpsAlias: "gamma-vps" })).status).toBe(200);
    expect(switched).toEqual(["gamma-vps"]);

    scan.mockResolvedValueOnce({
      ...emptyInventory(),
      instances: [{
        name: vps.vpsContainerName(bot.id),
        state: "running",
        vpsAlias: "gamma-vps",
        ownerBotId: bot.id,
        ownerName: bot.name,
        orphaned: false,
        inUse: false,
      }],
    });
    expect((await patch(bot.id, { vpsAlias: "delta-vps" })).status).toBe(409);
    expect((await patch(bot.id, { vpsAlias: "delta-vps", toolsOff: ["browser"] })).status).toBe(400);
    store.patchBot(bot.id, { busy: true });
    expect((await patch(bot.id, { vpsAlias: "delta-vps" })).status).toBe(409);
    expect(switched).toEqual(["gamma-vps"]);

    store.patchBot(bot.id, { busy: false });
    expect((await patch(bot.id, { vpsAlias: null })).status).toBe(200);
    expect(switched).toEqual(["gamma-vps", undefined]);
  });
  it("notifies vpsServerSwitched for a committed alias even when the profile save that follows throws", async () => {
    const switched: Array<string | undefined> = [];
    const { store, bot, patch } = fixture({
      vpsServerSwitched: (updated) => { switched.push(updated.vpsAlias); },
    });
    vi.spyOn(store, "patchBotProfile").mockImplementation(() => { throw new Error("saveBots failed"); });

    await expect(patch(bot.id, { vpsAlias: "gamma-vps", soul: "New instructions" })).rejects.toThrow("saveBots failed");
    expect(store.bot(bot.id)?.vpsAlias).toBe("gamma-vps");
    expect(switched).toEqual(["gamma-vps"]);
  });
});

describe("PATCH /api/bots/:id defaultBot: null", () => {
  it("demotes a hidden MausBot to a regular bot that shows in the sidebar again", async () => {
    const { store, bot, patch } = fixture();
    store.patchBot(bot.id, { defaultBot: {}, sidebarHidden: true });
    expect((await patch(bot.id, { defaultBot: null })).status).toBe(200);
    expect(store.bot(bot.id)?.defaultBot).toBeUndefined();
    expect(store.bot(bot.id)?.sidebarHidden).toBeUndefined();
  });
});

describe("PATCH /api/bots/:id toolsOff", () => {
  it("stores known groups once each in one order, clears them with null or an empty list, and refuses anything else", async () => {
    const { store, bot, patch } = fixture();
    expect((await patch(bot.id, { toolsOff: ["pages", "meetings", "pages"] })).status).toBe(200);
    expect(store.bot(bot.id)?.toolsOff).toEqual(["meetings", "pages"]);
    const refused = await patch(bot.id, { toolsOff: ["browser"] });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("toolsOff must be a list of meetings, data, pages, images, email");
    expect((await patch(bot.id, { toolsOff: "meetings" })).status).toBe(400);
    expect(store.bot(bot.id)?.toolsOff).toEqual(["meetings", "pages"]);
    expect((await patch(bot.id, { toolsOff: [] })).status).toBe(200);
    expect(store.bot(bot.id)?.toolsOff).toBeUndefined();
    await patch(bot.id, { toolsOff: ["data"] });
    expect((await patch(bot.id, { toolsOff: null })).status).toBe(200);
    expect(store.bot(bot.id)?.toolsOff).toBeUndefined();
  });
});

describe("PATCH /api/bots/:id localVm", () => {
  it("stores keepDesktopRunning, clears it with null, and refuses a malformed value", async () => {
    const { store, bot, patch } = fixture();
    expect((await patch(bot.id, { localVm: { keepDesktopRunning: true } })).status).toBe(200);
    expect(store.bot(bot.id)?.localVm).toEqual({ keepDesktopRunning: true });
    const other = store.createBot({ name: "Echo" });
    expect(store.bot(other.id)?.localVm).toBeUndefined();
    expect((await patch(bot.id, { localVm: { keepDesktopRunning: false } })).status).toBe(200);
    expect(store.bot(bot.id)?.localVm).toEqual({ keepDesktopRunning: false });
    expect((await patch(bot.id, { localVm: null })).status).toBe(200);
    expect(store.bot(bot.id)?.localVm).toBeUndefined();
    const refused = await patch(bot.id, { localVm: { keepDesktopRunning: "yes" } });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("localVm must be { keepDesktopRunning?: boolean }");
  });
});

describe("PATCH /api/bots/:id voicePlaybackRate", () => {
  it("saves a supported per-bot speed, rejects unsupported speeds, and clears back to workspace", async () => {
    const { store, bot, patch } = fixture();
    const saved = await patch(bot.id, { voicePlaybackRate: 1.5 });
    expect(saved.status).toBe(200);
    expect(saved.body.bot.voicePlaybackRate).toBe(1.5);
    expect(store.bot(bot.id)?.voicePlaybackRate).toBe(1.5);

    expect((await patch(bot.id, { voicePlaybackRate: 1.1 })).status).toBe(400);
    expect(store.bot(bot.id)?.voicePlaybackRate).toBe(1.5);
    expect((await patch(bot.id, { voicePlaybackRate: null })).status).toBe(200);
    expect(store.bot(bot.id)?.voicePlaybackRate).toBeUndefined();
  });
});

describe("PATCH /api/bots/:id liveVoice", () => {
  it.each(["nuri", "juni", "flitz", "brise", "sillage", "nira", "harema", "shida", "noeul"])("saves %s as the bot's Live call voice", async (liveVoice) => {
    const { store, bot, patch } = fixture();
    const response = await patch(bot.id, { liveVoice });
    expect(response.status).toBe(200);
    expect(response.body.bot.liveVoice).toBe(liveVoice);
    expect(store.bot(bot.id)?.liveVoice).toBe(liveVoice);
  });

  it("gives one bot its own Live call voice, leaves the others on the app's, clears it, and refuses a voice that is not a Live one", async () => {
    const { store, bot, patch } = fixture();
    const other = store.createBot({ name: "Echo" });
    expect((await patch(bot.id, { liveVoice: "cedar" })).status).toBe(200);
    expect(store.bot(bot.id)?.liveVoice).toBe("cedar");
    expect(store.bot(other.id)?.liveVoice).toBeUndefined();
    expect((await patch(bot.id, { liveVoice: "Kore" })).status).toBe(200);
    expect(store.bot(bot.id)?.liveVoice).toBe("Kore");
    expect((await patch(bot.id, { liveVoice: "cove" })).status).toBe(200);
    expect(store.bot(bot.id)?.liveVoice).toBe("cove");
    expect((await patch(bot.id, { liveVoice: "Kore" })).status).toBe(200);
    for (const liveVoice of ["robot", "kore", 7, "cedar ".repeat(3)]) {
      const refused = await patch(bot.id, { liveVoice });
      expect(refused.status, String(liveVoice)).toBe(400);
      expect(refused.body.error).toBe("liveVoice must be a GPT-Live, Gemini Live or Codex voice, or empty");
    }
    expect(store.bot(bot.id)?.liveVoice).toBe("Kore");
    expect((await patch(bot.id, { liveVoice: "" })).status).toBe(200);
    expect(store.bot(bot.id)?.liveVoice).toBeUndefined();
    await patch(bot.id, { liveVoice: "ash" });
    expect((await patch(bot.id, { liveVoice: null })).status).toBe(200);
    expect(store.bot(bot.id)?.liveVoice).toBeUndefined();
  });
});

describe("PATCH /api/bots/:id alwaysAllow", () => {
  it("stores the list once each, and refuses a list over the limit instead of cutting it", async () => {
    const { store, bot, patch } = fixture();
    const keys = Array.from({ length: 200 }, (_, i) => `tool_${i}`);
    expect((await patch(bot.id, { alwaysAllow: [...keys, keys[0]] })).status).toBe(200);
    expect(store.bot(bot.id)?.alwaysAllow).toEqual(keys);
    const refused = await patch(bot.id, { alwaysAllow: [...keys, "tool_200"] });
    expect(refused.status).toBe(400);
    expect(refused.body.errorKey).toBe("serverError.bot.alwaysAllowFull");
    expect(store.bot(bot.id)?.alwaysAllow).toEqual(keys);
  });
});

describe("PATCH /api/bots/:id phoneApps", () => {
  it("stores phoneApps and clears it with null", async () => {
    const { store, bot, patch } = fixture();

    const stored = await patch(bot.id, { phoneApps: { calendar: "read", location: "write" } });

    expect(stored.status).toBe(200);
    expect(store.bot(bot.id)?.phoneApps).toEqual({ calendar: "read", location: "write" });

    const cleared = await patch(bot.id, { phoneApps: null });

    expect(cleared.status).toBe(200);
    expect(store.bot(bot.id)?.phoneApps).toBeUndefined();
  });

  it("rejects an unknown capability or grant", async () => {
    const { store, bot, patch } = fixture();
    const error = "phoneApps must be { <calendar|reminders|contacts|location|home|messages|alarms|shortcuts|notifications>: read | write } or null";

    const unknownApp = await patch(bot.id, { phoneApps: { camera: "read" } });
    const unknownGrant = await patch(bot.id, { phoneApps: { calendar: "admin" } });

    expect(unknownApp.status).toBe(400);
    expect(unknownApp.body.error).toBe(error);
    expect(unknownGrant.status).toBe(400);
    expect(unknownGrant.body.error).toBe(error);
    expect(store.bot(bot.id)?.phoneApps).toBeUndefined();
  });

  it("treats a raised phone grant as loosening", async () => {
    const { store, bot, patch } = fixture();
    store.patchBot(bot.id, { phoneApps: { calendar: "read" } });
    store.patchBot(bot.id, { busy: true });

    const raised = await patch(bot.id, { phoneApps: { calendar: "write" } });
    const added = await patch(bot.id, { phoneApps: { calendar: "read", contacts: "read" } });

    expect(raised.status).toBe(409);
    expect(added.status).toBe(409);
    expect(store.bot(bot.id)?.phoneApps).toEqual({ calendar: "read" });

    const narrowed = await patch(bot.id, { phoneApps: {} });

    expect(narrowed.status).toBe(200);
  });

  it("treats clearing a narrower grant as loosening on any bot, since the default is every app", async () => {
    const { store, bot, patch } = fixture();
    store.patchBot(bot.id, { phoneApps: { calendar: "read" } });
    store.patchBot(bot.id, { busy: true });

    const cleared = await patch(bot.id, { phoneApps: null });
    store.patchBot(bot.id, { chiefOfStaff: true });
    const clearedOnChief = await patch(bot.id, { phoneApps: null });

    expect(cleared.status).toBe(409);
    expect(clearedOnChief.status).toBe(409);
    expect(store.bot(bot.id)?.phoneApps).toEqual({ calendar: "read" });
  });

  it("treats switching every app off from the default as tightening", async () => {
    const { store, bot, patch } = fixture();
    store.patchBot(bot.id, { busy: true });

    const off = await patch(bot.id, { phoneApps: {} });

    expect(off.status).toBe(200);
    expect(store.bot(bot.id)?.phoneApps).toEqual({});
  });

  it("refuses an archived conversation, which the main-thread resolver skips", async () => {
    const { store, bot, patch } = fixture();
    const archived = store.createTask(bot.id, "Done", false)!;
    store.patchTask(bot.id, archived.threadId, { archivedAt: Date.now() });
    expect((await patch(bot.id, { mainThreadChoice: archived.threadId })).status).toBe(400);
    expect(store.bot(bot.id)?.mainThreadChoice).toBeUndefined();
  });

  it("refuses a client session; the owner's paired phone may", async () => {
    const { store, bot, patch } = fixture();

    const client = await patch(bot.id, { phoneApps: { calendar: "write" } }, { auth: { kind: "session", via: "bearer", scopes: ["client"], session: { id: "s-member", email: "member@example.com", label: "Front desk" } } as unknown as RequestAuth });
    const paired = await patch(bot.id, { phoneApps: { calendar: "write" } }, { headers: { "x-openmausbot-companion": "1" } });

    expect(client.status).toBe(403);
    expect(paired.status).toBe(200);
    expect(store.bot(bot.id)?.phoneApps).toEqual({ calendar: "write" });
  });
});

describe("PATCH /api/bots/:id while the bot works", () => {
  const owner = { headers: { origin: "http://localhost:5173" } };

  it("saves MCP servers and tool selection for the next turn", async () => {
    const { store, bot, patch } = fixture();
    store.patchBot(bot.id, { mcpServers: ["notes"], busy: true });

    const added = await patch(bot.id, { mcpServers: ["notes", "docs"] }, owner);
    const narrowed = await patch(bot.id, { mcpServers: ["docs"] });
    const scoped = await patch(bot.id, { toolScope: { deny: ["mcp:docs:delete"] } });

    expect([added.status, narrowed.status, scoped.status]).toEqual([200, 200, 200]);
    expect(store.bot(bot.id)?.mcpServers).toEqual(["docs"]);
    expect(store.bot(bot.id)?.toolScope).toEqual({ deny: ["mcp:docs:delete"] });
  });

  it("still refuses a local script that widens MCP servers while any bot works", async () => {
    const { store, bot, patch } = fixture();
    store.patchBot(bot.id, { mcpServers: ["notes"], busy: true });

    const widened = await patch(bot.id, { mcpServers: ["notes", "docs"] });

    expect(widened.status).toBe(409);
    expect(store.bot(bot.id)?.mcpServers).toEqual(["notes"]);
  });
});

describe("PATCH /api/bots/:id MCP servers", () => {
  const owner = { headers: { origin: "http://localhost:5173" } };
  const names = (count: number) => Array.from({ length: count }, (_, i) => `server${i}`);

  it("saves more than 20 servers, up to as many as the install holds", async () => {
    const { store, bot, patch } = fixture();

    expect((await patch(bot.id, { mcpServers: names(30) }, owner)).status).toBe(200);
    expect(store.bot(bot.id)?.mcpServers).toHaveLength(30);
    expect((await patch(bot.id, { mcpServers: names(100) }, owner)).status).toBe(200);
    expect(await patch(bot.id, { mcpServers: names(101) }, owner)).toEqual({ status: 400, body: { error: "Select at most 100 MCP servers." } });
    expect(store.bot(bot.id)?.mcpServers).toHaveLength(100);
  });
});

describe("PATCH /api/bots/:id connectorScopes", () => {
  it("refuses a local-API widening while another bot works in a room, and still allows narrowing", async () => {
    let roomBotId = "";
    const { store, bot, patch } = fixture({
      activeGroupTurnForBot: (botId: string) => (botId === roomBotId ? { group: {} as never, threadId: "room-thread" } : null),
    });
    roomBotId = store.createBot({ name: "Room worker" }).id;
    const firstAndSecond: ConnectorScopes = { apps: { gmail: "read" }, accounts: { gmail: ["first", "second"] } };
    const firstOnly: ConnectorScopes = { apps: { gmail: "read" }, accounts: { gmail: ["first"] } };
    store.patchBot(bot.id, { connectorScopes: firstAndSecond });

    const widened = await patch(bot.id, { connectorScopes: { apps: { gmail: "read" }, accounts: { gmail: ["first", "second", "third"] } } });

    expect(widened.status).toBe(409);
    expect(store.bot(bot.id)?.connectorScopes).toEqual(firstAndSecond);

    const narrowed = await patch(bot.id, { connectorScopes: firstOnly });

    expect(narrowed.status).toBe(200);
    expect(store.bot(bot.id)?.connectorScopes).toEqual(firstOnly);
  });

  it("refuses a local-API widening when another bot starts working while the computer change is stopping this one", async () => {
    let otherBotId = "";
    const { store, bot, patch } = fixture({
      interruptAllDirectThreads: async () => { store.patchBot(otherBotId, { busy: true }); },
      routines: () => ({ activeBotRunForBot: () => null }),
    } as unknown as Partial<BotPatchRouteDeps>);
    otherBotId = store.createBot({ name: "Other worker" }).id;
    const firstOnly: ConnectorScopes = { apps: { gmail: "read" }, accounts: { gmail: ["first"] } };
    store.patchBot(bot.id, { computer: "local", connectorScopes: firstOnly });

    const widened = await patch(bot.id, { computer: "off", connectorScopes: { apps: { gmail: "read" }, accounts: { gmail: ["first", "second"] } } });

    expect(widened.status).toBe(409);
    expect(store.bot(bot.id)?.connectorScopes).toEqual(firstOnly);
  });

  it("refuses a local-API narrowing that became a widening after another change while the computer change was stopping this one", async () => {
    let otherBotId = "";
    let botId = "";
    const secondOnly: ConnectorScopes = { apps: { gmail: "read" }, accounts: { gmail: ["second"] } };
    const { store, bot, patch } = fixture({
      interruptAllDirectThreads: async () => {
        store.patchBot(botId, { connectorScopes: secondOnly });
        store.patchBot(otherBotId, { busy: true });
      },
      routines: () => ({ activeBotRunForBot: () => null }),
    } as unknown as Partial<BotPatchRouteDeps>);
    botId = bot.id;
    otherBotId = store.createBot({ name: "Other worker" }).id;
    const firstAndSecond: ConnectorScopes = { apps: { gmail: "read" }, accounts: { gmail: ["first", "second"] } };
    store.patchBot(bot.id, { computer: "local", connectorScopes: firstAndSecond });

    const stale = await patch(bot.id, { computer: "off", connectorScopes: { apps: { gmail: "read" }, accounts: { gmail: ["first"] } } });

    expect(stale.status).toBe(409);
    expect(store.bot(bot.id)?.connectorScopes).toEqual(secondOnly);
  });
});

describe("PATCH /api/bots/:id mainThreadChoice", () => {
  it("stores the conversation the person chose, clears it with null, and refuses a routine run or another bot's thread", async () => {
    const { store, bot, patch } = fixture();
    const chosen = store.createTask(bot.id, "Chosen", false)!;
    const run = store.createTask(bot.id, "Run", false)!;
    store.patchTask(bot.id, run.threadId, { routineRunId: "run-1" });
    const other = store.createBot({ name: "Other" });

    expect((await patch(bot.id, { mainThreadChoice: chosen.threadId })).status).toBe(200);
    expect(store.bot(bot.id)?.mainThreadChoice).toBe(chosen.threadId);

    for (const refused of [run.threadId, other.threadId, "missing", 7]) {
      expect((await patch(bot.id, { mainThreadChoice: refused })).status).toBe(400);
    }
    expect(store.bot(bot.id)?.mainThreadChoice).toBe(chosen.threadId);

    expect((await patch(bot.id, { mainThreadChoice: null })).status).toBe(200);
    expect(store.bot(bot.id)?.mainThreadChoice).toBeUndefined();
  });

  it("refuses a conversation the main-thread resolver can't pick, the same way as an unknown id", async () => {
    const { store, bot, patch, privateThreads } = fixture();
    const hidden = store.createTask(bot.id, "Private", false)!;
    privateThreads.add(hidden.threadId);
    const refused = await patch(bot.id, { mainThreadChoice: hidden.threadId });
    const unknown = await patch(bot.id, { mainThreadChoice: "missing" });
    expect(refused).toEqual(unknown);
    expect(refused.status).toBe(400);
    expect(store.bot(bot.id)?.mainThreadChoice).toBeUndefined();
  });

  it("refuses a client session and a member's paired device; the owner's paired phone sets it", async () => {
    const { store, bot, patch } = fixture();
    const member = { kind: "session", via: "bearer", scopes: ["client"], session: { id: "s-member", email: "member@example.com", label: "Front desk" } } as unknown as RequestAuth;
    const client = await patch(bot.id, { mainThreadChoice: bot.threadId }, { auth: member });
    const memberPhone = await patch(bot.id, { mainThreadChoice: bot.threadId }, { auth: member, headers: { "x-openmausbot-companion": "1" } });
    expect(client.status).toBe(403);
    expect(memberPhone.status).toBe(403);
    expect(store.bot(bot.id)?.mainThreadChoice).toBeUndefined();

    const ownerPhone = await patch(bot.id, { mainThreadChoice: bot.threadId }, { headers: { "x-openmausbot-companion": "1" } });
    expect(ownerPhone.status).toBe(200);
    expect(store.bot(bot.id)?.mainThreadChoice).toBe(bot.threadId);
  });

  it("clears projectId when promoting a foldered thread to mainThreadChoice", async () => {
    const { store, bot, patch } = fixture();
    const folder = store.createProject(bot.id, "Clients")!;
    const chosen = store.createTask(bot.id, "Client Thread", false, folder.id)!;
    expect(store.taskByThread(bot.id, chosen.threadId)?.projectId).toBe(folder.id);

    const res = await patch(bot.id, { mainThreadChoice: chosen.threadId });
    expect(res.status).toBe(200);
    expect(store.bot(bot.id)?.mainThreadChoice).toBe(chosen.threadId);
    expect(store.taskByThread(bot.id, chosen.threadId)?.projectId).toBeUndefined();
  });
});

describe("PATCH /api/bots/:id unread", () => {
  it("holds a mark made right after a reply was inserted mid-history, until a reply written later comes", async () => {
    const { store, bot, patch } = fixture();
    const first = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "First answer." });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Thanks.", at: 1 });
    store.insertMessageAfter(bot.threadId, first.id, { role: "bot", kind: "text", text: "A late note under the first answer." });
    expect((await patch(bot.id, { unread: true })).status).toBe(200);
    const held = () => stillHeldUnread(store.branchEnd(bot.threadId), store.taskByThread(bot.id, bot.threadId)?.heldUnread);
    expect(held(), "the inserted reply was there when the person marked").toBe(true);
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "A new answer.", at: 0 });
    expect(store.taskByThread(bot.id, bot.threadId)?.heldUnread, "a reply written after it ends it, whatever its clock").toBeUndefined();
  });

  it("marks the open main conversation, not a routine run on screen", async () => {
    const { store, bot, patch } = fixture();
    const openThreadId = bot.threadId;
    const routine = store.createTask(bot.id, "Daily check", true)!;
    store.patchTask(bot.id, routine.threadId, { routineRunId: "run-1", unread: false });
    expect(store.bot(bot.id)!.threadId).toBe(routine.threadId);
    expect((await patch(bot.id, { unread: true })).status).toBe(200);
    expect(store.taskByThread(bot.id, routine.threadId)?.unread).toBe(false);
    expect(store.taskByThread(bot.id, openThreadId)?.unread).toBe(true);
    expect(store.taskByThread(bot.id, openThreadId)?.heldUnread).toBeDefined();
    expect(store.bot(bot.id)?.unread).toBe(true);
  });
});

describe("PATCH /api/bots/:id memoryLearnAboutMe", () => {
  it("saves the switch for learning into About me only as true or false, and leaves what was saved on a bad value", async () => {
    const { store, bot, patch } = fixture();
    expect(store.bot(bot.id)?.memoryLearnAboutMe).toBeUndefined();
    expect((await patch(bot.id, { memoryLearnAboutMe: false })).status).toBe(200);
    expect(store.bot(bot.id)?.memoryLearnAboutMe).toBe(false);
    expect((await patch(bot.id, { memoryLearnAboutMe: "off" })).status).toBe(400);
    expect(store.bot(bot.id)?.memoryLearnAboutMe).toBe(false);
    expect((await patch(bot.id, { memoryLearnAboutMe: true })).status).toBe(200);
    expect(store.bot(bot.id)?.memoryLearnAboutMe).toBe(true);
  });
});

describe("PATCH /api/bots/:id fallback", () => {
  it("checks a backup's reasoning as a model choice is checked, saves what that check returns, and passes plain rows as before", async () => {
    const engine = { instanceId: "codex", driverKind: "codex", enabled: true, adapter: { capabilities: {} } } as unknown as ProviderInstance;
    const checkedModelSelection = vi.fn((raw: unknown) => {
      const row = raw as ModelSelection;
      return row.effort === ("turbo" as never)
        ? { ok: false as const, status: 400, error: `effort "turbo" is not recognized` }
        : { ok: true as const, selection: { instanceId: row.instanceId, model: row.model.trim(), ...(row.effort ? { effort: row.effort } : {}), ...(row.variant ? { variant: row.variant } : {}) } };
    });
    const { store, bot, patch } = fixture({ registry: { get: () => engine }, checkedModelSelection } as unknown as Partial<BotPatchRouteDeps>);

    const refused = await patch(bot.id, { fallback: [{ instanceId: "codex", model: "gpt-6", effort: "turbo" }] });
    expect(refused.status).toBe(400);
    expect(store.bot(bot.id)?.fallback).toBeUndefined();

    const saved = await patch(bot.id, { fallback: [
      { instanceId: "codex", model: "gpt-6-mini", effort: "low" },
      { instanceId: "codex", model: "gpt-6", variant: "medium" },
      { instanceId: "codex", model: "gpt-6-nano" },
    ] });
    expect(saved.status).toBe(200);
    expect(store.bot(bot.id)?.fallback).toEqual([
      { instanceId: "codex", model: "gpt-6-mini", effort: "low" },
      { instanceId: "codex", model: "gpt-6", variant: "medium" },
      { instanceId: "codex", model: "gpt-6-nano" },
    ]);
    // A row with no reasoning is saved as it was, without the model check a reasoning choice needs.
    expect(checkedModelSelection).toHaveBeenCalledTimes(3);
  });

  it("refuses a new backup that cannot take over the bot's workspace", async () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: {} } } as unknown as ProviderInstance;
    const openai = { instanceId: "openai", driverKind: "openai-compat", enabled: true, adapter: { capabilities: {} } } as unknown as ProviderInstance;
    const { store, bot, patch } = fixture({ registry: { get: (id: string) => id === "claude" ? claude : id === "openai" ? openai : null } } as unknown as Partial<BotPatchRouteDeps>);

    const refused = await patch(bot.id, { fallback: [{ instanceId: "openai", model: "gpt-5" }] });
    expect(refused).toEqual({ status: 400, body: { error: "This backup can't continue work in the same project folder (chat-only model)." } });
    expect(store.bot(bot.id)?.fallback).toBeUndefined();

    expect((await patch(bot.id, { fallback: [{ instanceId: "claude", model: "claude-haiku-5" }] })).status).toBe(200);
  });

  it("names the chat-only primary when refusing a workspace-capable backup", async () => {
    const openai = { instanceId: "openai", driverKind: "openai-compat", enabled: true, adapter: { capabilities: {} } } as unknown as ProviderInstance;
    const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: {} } } as unknown as ProviderInstance;
    const { store, bot, patch } = fixture({
      registry: { get: (id: string) => id === "openai" ? openai : id === "claude" ? claude : null },
      checkedModelSelection: (selection: { instanceId: string; model: string }) => ({ ok: true as const, selection }),
    } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { modelSelection: { instanceId: "openai", model: "gpt-5" } });

    const refused = await patch(bot.id, { fallback: [{ instanceId: "claude", model: "claude-haiku-5" }] });
    expect(refused).toEqual({
      status: 400,
      body: { error: "This AI can't keep a project folder (chat-only model), so a backup that works in files can't take over." },
    });
  });

  it("refuses a new backup that drops a tool the primary uses", async () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: { composioMcp: true } } } as unknown as ProviderInstance;
    const bare = { instanceId: "other-claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: { composioMcp: false } } } as unknown as ProviderInstance;
    const { bot, patch } = fixture({ registry: { get: (id: string) => id === "claude" ? claude : id === "other-claude" ? bare : null } } as unknown as Partial<BotPatchRouteDeps>);

    const refused = await patch(bot.id, { fallback: [{ instanceId: "other-claude", model: "claude-haiku-5" }] });
    expect(refused).toEqual({ status: 400, body: { error: "This backup can't continue work: it lacks this AI's tools or attachments." } });
  });

  it("accepts Grok Build unless This computer is needed below Full access", async () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: { localComputerMcp: true } } } as unknown as ProviderInstance;
    const grok = { instanceId: "grok", driverKind: "grokBuild", enabled: true, adapter: { capabilities: { localComputerMcp: "full-access" } } } as unknown as ProviderInstance;
    const { store, bot, patch } = fixture({ registry: { get: (id: string) => id === "claude" ? claude : id === "grok" ? grok : null } } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { approvalMode: "ask", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });

    expect((await patch(bot.id, { fallback: [{ instanceId: "grok", model: "grok-code" }] })).status).toBe(200);
    store.patchBot(bot.id, { fallback: [] });

    const refused = await patch(bot.id, { computer: "local", fallback: [{ instanceId: "grok", model: "grok-code" }] });
    expect(refused).toEqual({ status: 400, body: { error: "This backup can't continue work: it lacks this AI's tools or attachments." } });
    expect(store.bot(bot.id)?.fallback).toEqual([]);

    const saved = await patch(bot.id, { approvalMode: "full", computer: "local", fallback: [{ instanceId: "grok", model: "grok-code" }] });
    expect(saved.status).toBe(200);
    expect(store.bot(bot.id)?.fallback).toEqual([{ instanceId: "grok", model: "grok-code" }]);
  });

  it("uses the patch's own browser switch and disabled tool groups when checking a new backup", async () => {
    const claude = {
      instanceId: "claude", driverKind: "claudeAgent", enabled: true,
      adapter: { capabilities: { localComputerMcp: true, browserMcp: true, dataMcp: true } },
    } as unknown as ProviderInstance;
    const grok = {
      instanceId: "grok", driverKind: "grokBuild", enabled: true,
      adapter: { capabilities: { localComputerMcp: "full-access" } },
    } as unknown as ProviderInstance;
    const { store, bot, patch } = fixture({
      registry: { get: (id: string) => id === "claude" ? claude : id === "grok" ? grok : null },
      browserLive: { closeForBot: vi.fn() },
      forgetTemporaryBrowser: async () => {},
    } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { approvalMode: "ask", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });

    expect((await patch(bot.id, { fallback: [{ instanceId: "grok", model: "grok-code" }] })).status).toBe(400);
    expect((await patch(bot.id, { browser: false, toolsOff: ["data"], fallback: [{ instanceId: "grok", model: "grok-code" }] })).status).toBe(200);
    expect(store.bot(bot.id)).toMatchObject({ browser: false, toolsOff: ["data"] });
  });

  it("keeps an already-saved incompatible backup editable", async () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, adapter: { capabilities: {} } } as unknown as ProviderInstance;
    const openai = { instanceId: "openai", driverKind: "openai-compat", enabled: true, adapter: { capabilities: {} } } as unknown as ProviderInstance;
    const { store, bot, patch } = fixture({ registry: { get: (id: string) => id === "claude" ? claude : id === "openai" ? openai : null } } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { fallback: [{ instanceId: "openai", model: "gpt-5" }] });

    const saved = await patch(bot.id, { fallback: [{ instanceId: "openai", model: "gpt-5" }, { instanceId: "claude", model: "claude-haiku-5" }] });
    expect(saved.status).toBe(200);
    expect(store.bot(bot.id)?.fallback).toEqual([{ instanceId: "openai", model: "gpt-5" }, { instanceId: "claude", model: "claude-haiku-5" }]);
  });
});

describe("PATCH /api/bots/:id selected-only servers", () => {
  const withServers = (extra: Partial<BotPatchRouteDeps> = {}) => {
    const world = fixture({ cfg: { mcpServers: { notes: { command: "npx", enabled: true }, vinted: { command: "npx", enabled: true, optIn: true } } } as unknown as AppConfig, ...extra });
    return world;
  };

  it("saves the grants of a bot on every server, and a null clears them", async () => {
    const { store, bot, patch } = withServers();
    expect((await patch(bot.id, { mcpOptIns: ["vinted"] })).status).toBe(200);
    expect(store.bot(bot.id)?.mcpOptIns).toEqual(["vinted"]);
    expect(store.bot(bot.id)?.mcpServers).toBeUndefined();
    expect((await patch(bot.id, { mcpOptIns: null })).status).toBe(200);
    expect(store.bot(bot.id)?.mcpOptIns).toBeUndefined();
  });

  it("refuses what is not a list of server names", async () => {
    const { bot, patch } = withServers();
    expect((await patch(bot.id, { mcpOptIns: "vinted" })).status).toBe(400);
    expect((await patch(bot.id, { mcpOptIns: ["Not A Name!"] })).status).toBe(400);
    expect((await patch(bot.id, { mcpOptIns: Array.from({ length: 101 }, (_, index) => `s${index}`) })).status).toBe(400);
  });

  it("drops the grants when the bot gets a list of its own, and keeps them when it goes back to every server", async () => {
    const { store, bot, patch } = withServers();
    store.patchBot(bot.id, { mcpOptIns: ["vinted"] });
    expect((await patch(bot.id, { mcpServers: ["notes"] })).status).toBe(200);
    expect(store.bot(bot.id)).toMatchObject({ mcpServers: ["notes"] });
    expect(store.bot(bot.id)?.mcpOptIns).toBeUndefined();
    expect((await patch(bot.id, { mcpServers: null, mcpOptIns: ["vinted"] })).status).toBe(200);
    expect(store.bot(bot.id)?.mcpOptIns).toEqual(["vinted"]);
    expect((await patch(bot.id, { mcpServers: null })).status).toBe(200);
    expect(store.bot(bot.id)?.mcpOptIns).toEqual(["vinted"]);
  });

  it("treats a grant, or a list that names a selected-only server, as widening for a local script while a bot works", async () => {
    const { store, bot, patch } = withServers();
    store.patchBot(bot.id, { busy: true });
    expect((await patch(bot.id, { mcpOptIns: ["vinted"] })).status).toBe(409);
    expect((await patch(bot.id, { mcpServers: ["vinted"] })).status, "a list naming a selected-only server").toBe(409);
    expect(store.bot(bot.id)?.mcpOptIns).toBeUndefined();
    expect((await patch(bot.id, { mcpServers: ["notes"] })).status, "narrowing from every server").toBe(200);
    store.patchBot(bot.id, { mcpServers: undefined, mcpOptIns: ["vinted"] });
    expect((await patch(bot.id, { mcpOptIns: null })).status, "narrowing").toBe(200);
    expect((await patch(bot.id, { mcpOptIns: ["vinted"] }, { headers: { origin: "http://localhost:5173" } })).status, "the owner's own page").toBe(200);
  });

  it("lets a Team Cloud editor change grants as they may change a list, and no one below that", async () => {
    const member = { kind: "session", scopes: ["client"], session: { id: "s", email: "m@example.test" } } as unknown as RequestAuth;
    const sessions = { isLive: () => true } as unknown as BotPatchRouteDeps["sessions"];
    const editor = withServers({ levelOf: () => "edit", sessions });
    expect((await editor.patch(editor.bot.id, { mcpOptIns: ["vinted"] }, { auth: member })).status).toBe(200);
    const chatter = withServers({ levelOf: () => "chat", sessions });
    expect((await chatter.patch(chatter.bot.id, { mcpOptIns: ["vinted"] }, { auth: member })).status).toBe(403);
  });
});

describe("PATCH /api/bots/:id picker actions, worked out against what is saved now", () => {
  const servers = () => ({ notes: { command: "npx", enabled: true }, docs: { command: "npx", enabled: true }, vinted: { command: "npx", enabled: true, optIn: true }, mail: { command: "npx", enabled: false, optIn: true } });
  const world = (extra: Partial<BotPatchRouteDeps> = {}) => fixture({ cfg: { mcpServers: servers() } as unknown as AppConfig, ...extra });

  it("ticks a selected-only server as a grant and leaves the bot on every server, whatever page the tick came from", async () => {
    const { store, bot, patch } = world();
    expect((await patch(bot.id, { mcpSwitch: { name: "vinted", on: true } })).status).toBe(200);
    expect(store.bot(bot.id)).toMatchObject({ mcpOptIns: ["vinted"] });
    expect(store.bot(bot.id)!.mcpServers).toBeUndefined();
    expect((await patch(bot.id, { mcpSwitch: { name: "vinted", on: true } })).status, "a retry or a stale page asking for the state it already has").toBe(200);
    expect(store.bot(bot.id)).toMatchObject({ mcpOptIns: ["vinted"] });
  });

  it("does not hand a server it was just made selected-only to a bot that a stale page converted to a list", async () => {
    const { store, bot, patch } = world();
    expect((await patch(bot.id, { mcpSwitch: { name: "docs", on: false } })).status).toBe(200);
    expect(store.bot(bot.id)!.mcpServers).toEqual(["notes"]);
    expect(store.bot(bot.id)!.mcpServers).not.toContain("vinted");
    expect((await patch(bot.id, { mcpSwitch: { name: "mail", on: true } })).status).toBe(200);
    expect(store.bot(bot.id)!.mcpServers).toEqual(["notes", "mail"]);
  });

  it("keeps the grant of a switched-off selected-only server when unticking another one turns the bot into a list", async () => {
    const { store, bot, patch } = world();
    store.patchBot(bot.id, { mcpOptIns: ["mail"] });
    expect((await patch(bot.id, { mcpSwitch: { name: "notes", on: false } })).status).toBe(200);
    expect(store.bot(bot.id)).toMatchObject({ mcpServers: ["docs", "mail"] });
    expect(store.bot(bot.id)!.mcpOptIns).toBeUndefined();
  });

  it("goes back to every enabled server keeping its selected-only ones, and refuses a body that mixes the two ways", async () => {
    const { store, bot, patch } = world();
    store.patchBot(bot.id, { mcpServers: ["notes", "vinted"] });
    expect((await patch(bot.id, { mcpSwitch: { all: true } })).status).toBe(200);
    expect(store.bot(bot.id)!.mcpServers).toBeUndefined();
    expect(store.bot(bot.id)!.mcpOptIns).toEqual(["vinted"]);
    expect((await patch(bot.id, { mcpSwitch: { all: true }, mcpServers: [] })).status).toBe(400);
    expect((await patch(bot.id, { mcpSwitch: { name: "x" } })).status).toBe(400);
  });

  it("refuses a phone's first list that an older read of the servers put a selected-only one on", async () => {
    const { store, bot, patch } = world();
    const phone = { headers: { "x-openmausbot-companion": "1" } };
    expect(await patch(bot.id, { mcpServers: ["notes", "vinted"] }, phone), "docs switched off, vinted slipped in").toMatchObject({ status: 409, body: { error: expect.stringContaining("server choices changed") } });
    expect(store.bot(bot.id)!.mcpServers).toBeUndefined();
    expect((await patch(bot.id, { mcpServers: ["notes"] }, phone)).status, "docs switched off").toBe(200);
    store.patchBot(bot.id, { mcpServers: undefined });
    expect((await patch(bot.id, { mcpServers: ["notes", "docs", "vinted"] }, phone)).status, "vinted switched on").toBe(200);
    expect((await patch(bot.id, { mcpServers: ["vinted", "mail"] }, phone)).status, "a bot with a list of its own").toBe(200);
  });

  it("is an editor's to send and not a chatter's", async () => {
    const member = { kind: "session", scopes: ["client"], session: { id: "s", email: "m@example.test" } } as unknown as RequestAuth;
    const sessions = { isLive: () => true } as unknown as BotPatchRouteDeps["sessions"];
    const editor = world({ levelOf: () => "edit", sessions });
    expect((await editor.patch(editor.bot.id, { mcpSwitch: { name: "vinted", on: true } }, { auth: member })).status).toBe(200);
    const chatter = world({ levelOf: () => "chat", sessions });
    expect((await chatter.patch(chatter.bot.id, { mcpSwitch: { name: "vinted", on: true } }, { auth: member })).status).toBe(403);
  });
});

describe("PATCH /api/bots/:id This computer vs AI that needs Full access", () => {
  const claude = {
    instanceId: "claude", driverKind: "claudeAgent", enabled: true,
    adapter: { capabilities: { localComputerMcp: true } },
  } as unknown as ProviderInstance;
  const grok = {
    instanceId: "grok-build", driverKind: "grok-build", enabled: true,
    adapter: { capabilities: { localComputerMcp: "full-access" } },
  } as unknown as ProviderInstance;
  const engines = { get: (id: string) => id === "claude" ? claude : id === "grok-build" ? grok : null };
  const chosen = (raw: unknown): { ok: true; selection: ModelSelection } => {
    const row = raw as ModelSelection;
    return { ok: true, selection: { instanceId: row.instanceId, model: row.model } };
  };

  it("clears a sticky This computer when switching to Grok Build under Ask", async () => {
    const { store, bot, patch } = fixture({
      registry: engines,
      checkedModelSelection: chosen,
      supportsApprovalMode: () => true,
    } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { computer: "local", approvalMode: "ask", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });

    const result = await patch(bot.id, { modelSelection: { instanceId: "grok-build", model: "grok-code" } });
    expect(result.status).toBe(200);
    expect(store.bot(bot.id)?.computer).toBeUndefined();
    expect(store.bot(bot.id)?.modelSelection).toEqual({ instanceId: "grok-build", model: "grok-code" });
  });

  it("keeps This computer when Grok Build is on Full access", async () => {
    const { store, bot, patch } = fixture({
      registry: engines,
      checkedModelSelection: chosen,
      supportsApprovalMode: () => true,
    } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { computer: "local", approvalMode: "full", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });

    const result = await patch(bot.id, { modelSelection: { instanceId: "grok-build", model: "grok-code" } });
    expect(result.status).toBe(200);
    expect(store.bot(bot.id)?.computer).toBe("local");
  });

  it("clears This computer when leaving Full access on a Full-access-only AI", async () => {
    const { store, bot, patch } = fixture({
      registry: engines,
      checkedModelSelection: chosen,
      supportsApprovalMode: () => true,
    } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { computer: "local", approvalMode: "full", modelSelection: { instanceId: "grok-build", model: "grok-code" } });

    const result = await patch(bot.id, { approvalMode: "ask" });
    expect(result.status).toBe(200);
    expect(store.bot(bot.id)?.computer).toBeUndefined();
    expect(store.bot(bot.id)?.approvalMode).toBe("ask");
  });

  it("refuses an explicit This computer pick for Grok Build under Ask", async () => {
    const { store, bot, patch } = fixture({
      registry: engines,
      checkedModelSelection: chosen,
      supportsApprovalMode: () => true,
    } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { approvalMode: "ask", modelSelection: { instanceId: "grok-build", model: "grok-code" } });

    const result = await patch(bot.id, { computer: "local" });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: expect.stringMatching(/can't use this computer/i) });
    expect(store.bot(bot.id)?.computer).toBeUndefined();
  });
});

describe("PATCH /api/bots/:id from the owner's paired phone", () => {
  const phone = { headers: { "x-openmausbot-companion": "1" } };
  const engine = (instanceId: string) => ({ instanceId, driverKind: "claudeAgent", enabled: true, adapter: { capabilities: {} } }) as unknown as ProviderInstance;
  const setup = (extra: Partial<BotPatchRouteDeps> = {}) => fixture({ registry: { get: engine }, supportsApprovalMode: () => true, ...extra } as unknown as Partial<BotPatchRouteDeps>);

  it("changes what the phone's bot settings offer, as on the owner's Cloud", async () => {
    const { store, bot, patch } = setup();

    expect((await patch(bot.id, { approvalMode: "full" }, phone)).status).toBe(200);
    expect(store.bot(bot.id)?.approvalMode).toBe("full");
    expect((await patch(bot.id, { fallback: [{ instanceId: "claude.work", model: "claude-opus-5" }] }, phone)).status).toBe(200);
    expect(store.bot(bot.id)?.fallback).toEqual([{ instanceId: "claude.work", model: "claude-opus-5" }]);
    expect((await patch(bot.id, { mcpServers: ["warehouse"] }, phone)).status).toBe(200);
    expect(store.bot(bot.id)?.mcpServers).toEqual(["warehouse"]);
    expect((await patch(bot.id, { hidden: true }, phone)).status).toBe(200);
    expect(store.bot(bot.id)?.hidden).toBe(true);
  });

  it("changes what the bot may use, where it works, who sees it and how it runs, as the desktop does", async () => {
    const closeForBot = vi.fn();
    const refresh = vi.fn();
    const { store, bot, patch } = setup({ browserLive: { closeForBot }, cacheKeepWarm: { refresh } } as unknown as Partial<BotPatchRouteDeps>);
    const checker = store.createBot({ name: "Checker" });
    const folder = tmpdir();

    const saved = await patch(bot.id, {
      cwd: folder, computer: "browser", browser: true, recordBrowserSteps: true, xResearch: true, cloudBackend: "vps",
      composio: true, connectorScopes: { apps: { gmail: "read" } },
      visibility: "admins", checkWork: { checker: checker.id }, cacheKeepWarm: true, maxThreads: 2,
    }, phone);

    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(store.bot(bot.id)).toMatchObject({
      cwd: folder, computer: "browser", browser: true, recordBrowserSteps: true, xResearch: true, cloudBackend: "vps",
      composio: true, connectorScopes: { apps: { gmail: "read" } },
      visibility: "admins", checkWork: { checker: checker.id }, cacheKeepWarm: true, maxThreads: 2,
    });
    expect(closeForBot).toHaveBeenCalledWith(bot.id);
    expect(refresh).toHaveBeenCalled();
  });

  it("still checks each of those fields as it does for the desktop", async () => {
    const { store, bot, patch } = setup();
    store.patchBot(bot.id, { busy: true });

    expect((await patch(bot.id, { cwd: "/no/such/folder/here" }, phone)).status).toBe(400);
    expect((await patch(bot.id, { maxThreads: 999 }, phone)).status).toBe(400);
    expect((await patch(bot.id, { checkWork: { checker: bot.id } }, phone)).status).toBe(400);
    expect((await patch(bot.id, { cloudBackend: "vps" }, phone)).status).toBe(409);
    expect((await patch(bot.id, { browser: false }, phone)).status).toBe(409);
    const after = store.bot(bot.id)!;
    expect([after.cwd, after.maxThreads, after.cloudBackend, after.browser, after.checkWork]).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("moves a bot off This computer, never onto it", async () => {
    const { store, bot, patch } = setup({
      interruptAllDirectThreads: async () => {},
      routines: () => ({ activeBotRunForBot: () => null }),
    } as unknown as Partial<BotPatchRouteDeps>);
    store.patchBot(bot.id, { computer: "local" });

    expect((await patch(bot.id, { computer: "cloud" }, phone)).status).toBe(200);
    expect(store.bot(bot.id)?.computer).toBe("cloud");
    expect((await patch(bot.id, { computer: null }, phone)).status).toBe(403);
    expect((await patch(bot.id, { cloudBackend: ["vps"] }, phone)).status).toBe(403);
    const refused = await patch(bot.id, { computer: "local" }, phone);
    expect(refused).toMatchObject({ status: 403, body: { error: "Set on the computer: a bot's \"computer\"." } });
    expect(store.bot(bot.id)?.computer).toBe("cloud");
  });

  it("still needs the Auto warning confirmed for This computer, and still leaves Custom to the desktop", async () => {
    const { store, bot, patch } = setup();
    store.patchBot(bot.id, { computer: "local", approvalMode: "ask" });

    expect((await patch(bot.id, { approvalMode: "auto" }, phone)).status).toBe(400);
    expect((await patch(bot.id, { approvalMode: "auto", acknowledgeLocalAuto: true }, phone)).status).toBe(200);
    expect(store.bot(bot.id)?.approvalMode).toBe("auto");
    expect((await patch(bot.id, { approvalMode: "custom" }, phone)).status).toBe(403);
  });

  it.each<Record<string, unknown>>([
    { computer: "local" },
    { toolScope: "all" },
    { reportsTo: "bot_other" },
    { chiefOfStaff: "yes" },
    { alwaysAllow: ["Bash(rm -rf /)"] },
    { approvalMode: "full", computer: "local" },
    { localVm: { keepDesktopRunning: true } },
  ])("keeps This computer, its tool scope and chain of command on the host: %j", async (body) => {
    const { store, bot, patch } = setup();
    const refused = await patch(bot.id, body, phone);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/^Set on the computer: a bot's ".+"\.$/);
    expect(store.bot(bot.id)?.approvalMode).not.toBe("full");
  });

  it("does not widen a member's session that comes through a companion", async () => {
    const { store, bot, patch } = setup();
    const member = { kind: "session", via: "bearer", scopes: ["client"], session: { id: "s", label: "Phone", scopes: ["client"] } } as unknown as RequestAuth;

    expect((await patch(bot.id, { approvalMode: "full" }, { ...phone, auth: member })).status).toBe(403);
    expect(store.bot(bot.id)?.approvalMode).not.toBe("full");
  });
});
