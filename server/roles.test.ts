import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminActionRow } from "./admin-activity.ts";
import { VisibleSet } from "./bot-visibility.ts";
import { json, readBody } from "./harness/http.ts";
import { createRbacHost } from "./host/rbac-host.ts";
import { createVisibilityHost } from "./host/visibility-host.ts";
import { pairingRequest } from "./pairing-request.ts";
import { resolveRequestAuth, type RequestAuth } from "./request-auth.ts";
import {
  DEFAULT_ADMIN_ROLE,
  isRestrictedRole,
  isValidRoleName,
  narrowRole,
  RoleStore,
} from "./roles.ts";
import { dispatchRoutes, PASS } from "./routes/pass.ts";
import { createRoleRoutes } from "./routes/roles.ts";
import { SessionRegistry } from "./sessions.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempDir(prefix = "omb-roles-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function tempFile(name: string): string {
  return join(tempDir(), name);
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const BOT_SOCIAL = "bot-social";
const BOT_PURCHASING = "bot-purchasing";
const BOT_VIDEO = "bot-video";
const BOT_PEER_B = "bot-peer-b";
const BOT_PRIVATE = "bot-private";
const BOT_LATERAL = "bot-lateral";

describe("role helper utilities", () => {
  it("validates role names and rejects invalid syntax and reserved prototype keys", () => {
    expect(isValidRoleName("admin")).toBe(true);
    expect(isValidRoleName("shop")).toBe(true);
    expect(isValidRoleName("team-ops_1")).toBe(true);
    expect(isValidRoleName("a".repeat(64))).toBe(true);

    expect(isValidRoleName("")).toBe(false);
    expect(isValidRoleName("INVALID")).toBe(false);
    expect(isValidRoleName("Shop")).toBe(false);
    expect(isValidRoleName("_leading")).toBe(false);
    expect(isValidRoleName("-leading")).toBe(false);
    expect(isValidRoleName("has space")).toBe(false);
    expect(isValidRoleName("a/b")).toBe(false);
    expect(isValidRoleName("a.b")).toBe(false);
    expect(isValidRoleName("a".repeat(65))).toBe(false);
    expect(isValidRoleName("__proto__")).toBe(false);
    expect(isValidRoleName("constructor")).toBe(false);
    expect(isValidRoleName("prototype")).toBe(false);
  });

  it("distinguishes restricted roles from admin and undefined", () => {
    expect(isRestrictedRole(undefined)).toBe(false);
    expect(isRestrictedRole("")).toBe(false);
    expect(isRestrictedRole("admin")).toBe(false);
    expect(isRestrictedRole("shop")).toBe(true);
    expect(isRestrictedRole("ops")).toBe(true);
  });

  it("narrows compatible roles and rejects two distinct restricted roles", () => {
    expect(narrowRole(undefined, undefined)).toEqual({ ok: true });
    expect(narrowRole("admin", undefined)).toEqual({ ok: true });
    expect(narrowRole(undefined, "admin")).toEqual({ ok: true });
    expect(narrowRole("admin", "admin")).toEqual({ ok: true });

    expect(narrowRole("shop", undefined)).toEqual({ ok: true, role: "shop" });
    expect(narrowRole(undefined, "shop")).toEqual({ ok: true, role: "shop" });
    expect(narrowRole("admin", "shop")).toEqual({ ok: true, role: "shop" });
    expect(narrowRole("shop", "admin")).toEqual({ ok: true, role: "shop" });
    expect(narrowRole("shop", "shop")).toEqual({ ok: true, role: "shop" });

    const conflict = narrowRole("shop", "ops");
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error).toContain("shop");
      expect(conflict.error).toContain("ops");
    }
  });
});

it("holds the outer role through a nested room retry and releases it on exit", () => {
  const host = createRbacHost({
    roles: new RoleStore({ file: tempFile("roles.json") }),
    store: () => { throw new Error("unexpected store access"); },
    routines: () => null, directRole: () => undefined, handoffRole: () => undefined, forgetHandoff: vi.fn(),
  });
  const initial = host.enterRoomTurnRole("thread", { sessionRole: "sales" });
  const retry = host.enterRoomTurnRole("thread");
  expect(retry.roomRole).toBe("sales");
  retry.exit();
  expect(host.activeRoleForThread("thread")).toBe("sales");
  initial.exit();
  expect(host.activeRoleForThread("thread")).toBeUndefined();
});

describe("RoleStore RBAC policy engine", () => {
  it("seeds admin and custom roles, persists atomically, and fails closed on unknown/deleted roles", () => {
    const file = tempFile("roles.json");
    const store = new RoleStore({
      file,
      seedRoles: {
        shop: {
          description: "Shop PC",
          scopes: ["client"],
          allowedBotIds: [BOT_SOCIAL],
          allowedPeerIds: [BOT_VIDEO],
          mcpServers: "*",
          botOverrides: {},
        },
      },
    });
    expect(store.visibleBots("admin")).toBe("*");
    expect(store.visibleBots("shop")).toEqual([BOT_SOCIAL]);
    expect(store.visibleBots("nonexistent")).toEqual([]);
    expect(store.allowsPeer("nonexistent", BOT_SOCIAL, BOT_VIDEO)).toBe(false);
    expect(store.filterMcp("nonexistent", BOT_SOCIAL, { hindsight: {}, ebay: {} })).toEqual({});

    // Reload from disk preserves seeded roles.
    const reloaded = new RoleStore({ file });
    expect(reloaded.visibleBots("shop")).toEqual([BOT_SOCIAL]);
    expect(reloaded.remove("admin").ok).toBe(false);
    expect(reloaded.remove("shop").ok).toBe(true);
    expect(reloaded.visibleBots("shop")).toEqual([]);
  });

  it("enforces peer allowlists transitively and respects per-bot botOverrides", () => {
    const store = new RoleStore({
      file: tempFile("roles.json"),
      seedRoles: {
        shop: {
          scopes: ["client"],
          allowedBotIds: [BOT_SOCIAL],
          allowedPeerIds: [BOT_VIDEO],
          mcpServers: "*",
          botOverrides: {
            [BOT_SOCIAL]: { mcpServers: ["ebay"] },
            [BOT_VIDEO]: { allowedPeerIds: [], mcpServers: [] },
          },
        },
      },
    });
    // Entry bot -> allowed peer: allowed. Entry bot -> private bot: blocked.
    expect(store.allowsPeer("shop", BOT_SOCIAL, BOT_VIDEO)).toBe(true);
    expect(store.allowsPeer("shop", BOT_SOCIAL, BOT_PRIVATE)).toBe(false);
    // Explicit per-bot override allowedPeerIds: [] blocks even return links.
    expect(store.allowsPeer("shop", BOT_VIDEO, BOT_SOCIAL)).toBe(false);
    expect(store.allowsPeer("shop", BOT_VIDEO, BOT_PRIVATE)).toBe(false);
    // Per-bot MCP overrides intersect without widening.
    const servers = { hindsight: { url: "h" }, ebay: { url: "e" } };
    expect(Object.keys(store.filterMcp("shop", BOT_SOCIAL, servers))).toEqual(["ebay"]);
    expect(Object.keys(store.filterMcp("shop", BOT_VIDEO, servers))).toEqual([]);
    // Admin remains completely unrestricted.
    expect(store.allowsPeer("admin", BOT_SOCIAL, BOT_PRIVATE)).toBe(true);
    expect(Object.keys(store.filterMcp("admin", BOT_SOCIAL, servers))).toEqual(["hindsight", "ebay"]);
  });

  it("enforces hub-and-spoke allowsPeer and uses Object.hasOwn for botOverrides (F-24f)", () => {
    const store = new RoleStore({
      file: tempFile("roles.json"),
      seedRoles: {
        shop: {
          scopes: ["client"],
          allowedBotIds: [BOT_SOCIAL, BOT_PURCHASING],
          allowedPeerIds: [BOT_VIDEO, BOT_PEER_B],
          mcpServers: ["ebay"],
        },
        shop_override: {
          scopes: ["client"],
          allowedBotIds: [BOT_SOCIAL, BOT_PURCHASING],
          allowedPeerIds: [BOT_VIDEO, BOT_PEER_B],
          mcpServers: "*",
          botOverrides: {
            [BOT_VIDEO]: { allowedPeerIds: [BOT_PEER_B] },
          },
        },
      },
    });

    // Entry bot reaches allowed peer, cannot reach unlisted bot.
    expect(store.allowsPeer("shop", BOT_SOCIAL, BOT_VIDEO)).toBe(true);
    expect(store.allowsPeer("shop", BOT_SOCIAL, BOT_PRIVATE)).toBe(false);

    // Delegated peer can return to entry bots, cannot hop laterally to another delegated peer or unlisted bot.
    expect(store.allowsPeer("shop", BOT_VIDEO, BOT_SOCIAL)).toBe(true);
    expect(store.allowsPeer("shop", BOT_VIDEO, BOT_PURCHASING)).toBe(true);
    expect(store.allowsPeer("shop", BOT_VIDEO, BOT_PEER_B)).toBe(false);
    expect(store.allowsPeer("shop", BOT_VIDEO, BOT_PRIVATE)).toBe(false);

    // Explicit botOverrides[bot-video].allowedPeerIds enables the lateral hop.
    expect(store.allowsPeer("shop_override", BOT_VIDEO, BOT_PEER_B)).toBe(true);
    expect(store.allowsPeer("shop_override", BOT_VIDEO, BOT_PRIVATE)).toBe(false);

    // Object.hasOwn lookup prevents Object.prototype property collisions in allowsPeer and filterMcp.
    const servers = { ebay: { url: "e" }, hindsight: { url: "h" } };
    for (const protoKey of ["toString", "constructor", "valueOf", "hasOwnProperty"]) {
      expect(() => store.allowsPeer("shop", protoKey, BOT_VIDEO)).not.toThrow();
      expect(store.allowsPeer("shop", protoKey, BOT_VIDEO)).toBe(false);
      expect(() => store.filterMcp("shop", protoKey, servers)).not.toThrow();
      expect(Object.keys(store.filterMcp("shop", protoKey, servers))).toEqual(["ebay"]);
    }
  });

  it("allows entry bot to reach sibling entry bot in allowedBotIds (F-24f)", () => {
    const store = new RoleStore({
      file: tempFile("roles.json"),
      seedRoles: {
        shop: {
          scopes: ["client"],
          allowedBotIds: [BOT_SOCIAL, BOT_PURCHASING],
          allowedPeerIds: [BOT_VIDEO, BOT_PEER_B],
          mcpServers: "*",
        },
      },
    });
    expect(store.allowsPeer("shop", BOT_SOCIAL, BOT_PURCHASING)).toBe(true);
    expect(store.allowsPeer("shop", BOT_PURCHASING, BOT_SOCIAL)).toBe(true);
  });

  it("allows delegated peer to return to entry bots when allowedBotIds is '*' (F-24f)", () => {
    const store = new RoleStore({
      file: tempFile("roles.json"),
      seedRoles: {
        wildcard_entry: {
          scopes: ["client"],
          allowedBotIds: "*",
          allowedPeerIds: [BOT_VIDEO, BOT_LATERAL],
          mcpServers: "*",
        },
      },
    });
    expect(store.allowsPeer("wildcard_entry", BOT_SOCIAL, BOT_VIDEO)).toBe(true);
    expect(store.allowsPeer("wildcard_entry", BOT_VIDEO, BOT_SOCIAL)).toBe(true);
    expect(store.allowsPeer("wildcard_entry", BOT_VIDEO, BOT_PURCHASING)).toBe(true);
  });

  it("fails closed on corrupt or invalid roles.json without overwriting the file on disk (F-10)", () => {
    const corruptFile = tempFile("roles.json");
    const corruptRaw = "{not valid json!!";
    writeFileSync(corruptFile, corruptRaw, "utf8");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const store = new RoleStore({
      file: corruptFile,
      seedRoles: {
        shop: {
          scopes: ["client"],
          allowedBotIds: [BOT_SOCIAL],
          allowedPeerIds: [],
          mcpServers: [],
        },
      },
    });
    expect(Object.keys(store.list())).toEqual(["admin"]);
    expect(store.get("admin")).toEqual(DEFAULT_ADMIN_ROLE);
    expect(store.visibleBots("shop")).toEqual([]);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(readFileSync(corruptFile, "utf8")).toBe(corruptRaw);

    // Schema-invalid JSON also fails closed without overwriting.
    const badSchemaFile = tempFile("roles-bad-schema.json");
    const badSchemaRaw = JSON.stringify({ version: 2, roles: { shop: {} } });
    writeFileSync(badSchemaFile, badSchemaRaw, "utf8");
    const store2 = new RoleStore({ file: badSchemaFile });
    expect(Object.keys(store2.list())).toEqual(["admin"]);
    expect(errSpy).toHaveBeenCalledTimes(2);
    expect(readFileSync(badSchemaFile, "utf8")).toBe(badSchemaRaw);
  });

  it("clamps tampered non-admin scopes and restores immutable admin invariants on load (F-10)", () => {
    const file = tempFile("roles.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        roles: {
          admin: {
            description: "Kept admin description",
            scopes: ["client"],
            allowedBotIds: [BOT_SOCIAL],
            allowedPeerIds: [],
            mcpServers: [],
            botOverrides: { [BOT_SOCIAL]: { mcpServers: [] } },
          },
          shop: {
            description: "Escalated on disk",
            scopes: ["admin", "client"],
            allowedBotIds: [BOT_SOCIAL],
            allowedPeerIds: [BOT_VIDEO],
            mcpServers: ["ebay"],
          },
        },
      }),
      "utf8",
    );

    const store = new RoleStore({ file });
    const admin = store.get("admin");
    expect(admin).toEqual({
      ...DEFAULT_ADMIN_ROLE,
      description: "Kept admin description",
    });
    expect(store.scopesFor("admin")).toEqual(["admin", "client"]);

    const shop = store.get("shop");
    expect(shop?.scopes).toEqual(["client"]);
    expect(store.scopesFor("shop")).toEqual(["client"]);
  });

  it("rejects reserved role names and reserved botOverrides keys on upsert and strips them on load (F-10)", () => {
    const store = new RoleStore({ file: tempFile("roles.json") });
    const validDef = {
      scopes: ["client"],
      allowedBotIds: [BOT_SOCIAL],
      allowedPeerIds: [],
      mcpServers: "*",
    };

    for (const reserved of ["__proto__", "constructor", "prototype"]) {
      expect(store.upsert(reserved, validDef).ok).toBe(false);
      expect(store.remove(reserved)).toMatchObject({ ok: false, status: 400 });
      const withReservedOverride = JSON.parse(
        `{"scopes":["client"],"allowedBotIds":["${BOT_SOCIAL}"],"allowedPeerIds":[],"mcpServers":"*","botOverrides":{"${reserved}":{"mcpServers":[]}}}`,
      );
      expect(store.upsert("shop", withReservedOverride).ok).toBe(false);
    }

    // Tampered file containing reserved role names and reserved botOverrides keys strips them on load.
    const file = tempFile("roles-reserved.json");
    const rawFile = `{"version":1,"roles":{
      "constructor":{"scopes":["client"],"allowedBotIds":["${BOT_SOCIAL}"],"allowedPeerIds":[],"mcpServers":[]},
      "prototype":{"scopes":["client"],"allowedBotIds":["${BOT_SOCIAL}"],"allowedPeerIds":[],"mcpServers":[]},
      "shop":{"scopes":["client"],"allowedBotIds":["${BOT_SOCIAL}"],"allowedPeerIds":[],"mcpServers":"*","botOverrides":{
        "__proto__":{"mcpServers":[]},
        "constructor":{"mcpServers":[]},
        "prototype":{"mcpServers":[]},
        "${BOT_SOCIAL}":{"mcpServers":["ebay"]}
      }}
    }}`;
    writeFileSync(file, rawFile, "utf8");

    const loaded = new RoleStore({ file });
    expect(Object.keys(loaded.list()).sort()).toEqual(["admin", "shop"]);
    expect(loaded.has("__proto__")).toBe(false);
    expect(loaded.has("constructor")).toBe(false);
    expect(loaded.has("prototype")).toBe(false);
    expect(loaded.get("constructor")).toBeNull();
    expect(loaded.get("prototype")).toBeNull();
    expect(Object.keys(loaded.get("shop")?.botOverrides ?? {})).toEqual([BOT_SOCIAL]);
  });

  it("creates nested parent directories and writes roles.json with mode 0o600 (F-24c)", () => {
    const root = tempDir("omb-roles-nested-");
    const nestedFile = join(root, "a", "b", "c", "roles.json");
    const store = new RoleStore({
      file: nestedFile,
      seedRoles: {
        shop: {
          scopes: ["client"],
          allowedBotIds: [BOT_SOCIAL],
          allowedPeerIds: [],
          mcpServers: "*",
        },
      },
    });
    expect(existsSync(nestedFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(nestedFile).mode & 0o777).toBe(0o600);
    }
    const updated = store.upsert("ops", {
      scopes: ["client"],
      allowedBotIds: [BOT_PURCHASING],
      allowedPeerIds: [],
      mcpServers: "*",
    });
    expect(updated.ok).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(nestedFile).mode & 0o777).toBe(0o600);
    }
  });

  it("rolls back in-memory state and suppresses onChange listeners when persist fails (F-24a)", () => {
    const root = tempDir("omb-roles-fail-");
    const subDir = join(root, "store-dir");
    const file = join(subDir, "roles.json");
    const store = new RoleStore({
      file,
      seedRoles: {
        shop: {
          scopes: ["client"],
          allowedBotIds: [BOT_SOCIAL],
          allowedPeerIds: [BOT_VIDEO],
          mcpServers: "*",
        },
      },
    });
    const before = store.list();
    const onChange = vi.fn();
    store.onChange(onChange);

    // Replace parent directory with a regular file so mkdirSync / atomic write fails deterministically.
    rmSync(subDir, { recursive: true, force: true });
    writeFileSync(subDir, "blocker-file", "utf8");

    expect(() =>
      store.upsert("ops", {
        scopes: ["client"],
        allowedBotIds: [BOT_PURCHASING],
        allowedPeerIds: [],
        mcpServers: "*",
      }),
    ).toThrow();
    expect(store.get("ops")).toBeNull();
    expect(store.list()).toEqual(before);
    expect(onChange).not.toHaveBeenCalled();

    expect(() =>
      store.upsert("admin", {
        ...DEFAULT_ADMIN_ROLE,
        description: "Should not stick",
      }),
    ).toThrow();
    expect(store.get("admin")).toEqual(before.admin);
    expect(onChange).not.toHaveBeenCalled();

    expect(() => store.remove("shop")).toThrow();
    expect(store.get("shop")).toEqual(before.shop);
    expect(store.list()).toEqual(before);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps the built-in admin role immutable except description (F-24e)", () => {
    const file = tempFile("roles.json");
    const store = new RoleStore({ file });

    expect(store.upsert("admin", {
      scopes: ["admin", "client"],
      allowedBotIds: [BOT_SOCIAL],
      allowedPeerIds: "*",
      mcpServers: "*",
    }).ok).toBe(false);

    expect(store.upsert("admin", {
      scopes: ["admin", "client"],
      allowedBotIds: "*",
      allowedPeerIds: [BOT_VIDEO],
      mcpServers: "*",
    }).ok).toBe(false);

    expect(store.upsert("admin", {
      scopes: ["admin", "client"],
      allowedBotIds: "*",
      allowedPeerIds: "*",
      mcpServers: ["ebay"],
    }).ok).toBe(false);

    expect(store.upsert("admin", {
      scopes: ["admin", "client"],
      allowedBotIds: "*",
      allowedPeerIds: "*",
      mcpServers: "*",
      botOverrides: { [BOT_SOCIAL]: { mcpServers: [] } },
    }).ok).toBe(false);

    expect(store.upsert("admin", {
      scopes: ["client"],
      allowedBotIds: "*",
      allowedPeerIds: "*",
      mcpServers: "*",
    }).ok).toBe(false);

    const ok = store.upsert("admin", {
      description: "Workspace administrators",
      scopes: ["admin"],
      allowedBotIds: "*",
      allowedPeerIds: "*",
      mcpServers: "*",
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.role).toEqual({
        ...DEFAULT_ADMIN_ROLE,
        description: "Workspace administrators",
      });
    }
    const reloaded = new RoleStore({ file });
    expect(reloaded.get("admin")).toEqual({
      ...DEFAULT_ADMIN_ROLE,
      description: "Workspace administrators",
    });
  });

  it("rejects non-admin roles claiming admin scope in upsert and pairingRequest", () => {
    const store = new RoleStore({ file: tempFile("roles.json") });
    const bad = store.upsert("shop", {
      scopes: ["admin", "client"],
      allowedBotIds: [BOT_SOCIAL],
      allowedPeerIds: [],
      mcpServers: [],
    });
    expect(bad.ok).toBe(false);
    expect("error" in pairingRequest({ role: "shop", scopes: ["admin", "client"] })).toBe(true);
    expect(pairingRequest({ role: "shop" })).toEqual({ role: "shop" });
  });

  it("binds role through pairing exchange, persists across reload, and isolates VisibleSet cache from unscoped sessions", () => {
    const sessionsFile = tempFile("sessions.json");
    const sessions = new SessionRegistry({ file: sessionsFile });
    const opened = sessions.openPairing({ role: "shop", label: "Shop PC" });
    const exchanged = sessions.exchange({ code: opened.code, label: "Shop PC", source: "100.92.40.10" });
    expect(exchanged.ok).toBe(true);
    if (!exchanged.ok) return;
    expect(exchanged.session.role).toBe("shop");
    expect(exchanged.session.scopes).toEqual(["client"]);

    // Reload sessions from disk and confirm role survives.
    const reloadedSessions = new SessionRegistry({ file: sessionsFile });
    const verified = reloadedSessions.authenticate(exchanged.token);
    expect(verified?.role).toBe("shop");
    expect(verified?.scopes).toEqual(["client"]);

    // VisibilityHost keeps an unscoped client session seeing all bots while shop sees only bot-social.
    const roles = new RoleStore({
      file: tempFile("roles.json"),
      seedRoles: {
        shop: {
          scopes: ["client"],
          allowedBotIds: [BOT_SOCIAL],
          allowedPeerIds: [BOT_VIDEO],
          mcpServers: "*",
        },
      },
    });
    const bots = [
      { id: BOT_SOCIAL, threadId: "t-social", tasks: [{ threadId: "t-social" }, { threadId: "t-social-2" }] },
      { id: BOT_VIDEO, threadId: "t-video", tasks: [{ threadId: "t-video" }] },
      { id: BOT_PRIVATE, threadId: "t-private", tasks: [{ threadId: "t-private" }] },
    ];
    const groups = [
      { id: "g-everyone", threadId: "t-everyone", memberIds: [BOT_SOCIAL, BOT_VIDEO, BOT_PRIVATE] },
    ];
    const host = createVisibilityHost({
      store: () => ({
        bots: bots as never,
        groups: groups as never,
        bot: (id) => bots.find((b) => b.id === id) as never,
        group: (id) => groups.find((g) => g.id === id) as never,
        botByThread: (tid) => bots.find((b) => b.threadId === tid || b.tasks.some((t) => t.threadId === tid)) as never,
        groupByThread: (tid) => groups.find((g) => g.threadId === tid) as never,
        patchGroup: () => null,
      }),
      routines: () => null,
      team: false,
      roleBots: (role) => roles.visibleBots(role),
      audiencesFor: () => undefined,
      threadsReferencing: () => [],
    });

    const phoneAuth = { kind: "session", via: "bearer", scopes: ["client"], session: { id: "s-phone", scopes: ["client"] } } as never;
    const shopAuth = { kind: "session", via: "bearer", scopes: ["client"], session: { id: "s-shop", scopes: ["client"], role: "shop" } } as never;

    const phoneVis = host.visibleTo(host.viewerFor(phoneAuth));
    const shopVis = host.visibleTo(host.viewerFor(shopAuth));

    expect(phoneVis.bot(BOT_SOCIAL)).toBe(true);
    expect(phoneVis.bot(BOT_VIDEO)).toBe(true);
    expect(phoneVis.bot(BOT_PRIVATE)).toBe(true);
    expect(phoneVis.group("g-everyone")).toBe(true);

    expect(shopVis.bot(BOT_SOCIAL)).toBe(true);
    expect(shopVis.thread("t-social")).toBe(true);
    expect(shopVis.thread("t-social-2")).toBe(true);
    expect(shopVis.bot(BOT_VIDEO)).toBe(false);
    expect(shopVis.bot(BOT_PRIVATE)).toBe(false);
    expect(shopVis.thread("t-private")).toBe(false);
    expect(shopVis.group("g-everyone")).toBe(false);

    // Regression: a long-lived SSE client holding an older Viewer object must see updated role bots
    // after roles.upsert() + forgetVisibility() without poisoning visibleSets with the old bot list.
    const capturedViewer = host.viewerFor(shopAuth);
    expect(host.visibleTo(capturedViewer).bot(BOT_VIDEO)).toBe(false);
    roles.upsert("shop", {
      scopes: ["client"],
      allowedBotIds: [BOT_SOCIAL, BOT_VIDEO],
      allowedPeerIds: [BOT_VIDEO],
      mcpServers: "*",
    });
    host.forgetVisibility();
    expect(host.visibleTo(capturedViewer).bot(BOT_VIDEO)).toBe(true);
    expect(host.visibleTo(host.viewerFor(shopAuth)).bot(BOT_VIDEO)).toBe(true);

    // Explicit empty allowedBotIds (deleted role) fails closed.
    const emptyVis = new VisibleSet(bots, groups, { kind: "member", role: "deleted", allowedBotIds: [] });
    expect(emptyVis.bot(BOT_SOCIAL)).toBe(false);
    expect(emptyVis.group("g-everyone")).toBe(false);
  });
});

describe("createRoleRoutes HTTP API (G-4)", () => {
  async function startRoleApi() {
    const dir = tempDir("omb-role-http-");
    const roles = new RoleStore({ file: join(dir, "roles.json") });
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
    const recorded: Array<{ auth: RequestAuth; row: Omit<AdminActionRow, "at" | "actor"> }> = [];
    const onDeleteRole = vi.fn((name: string) => sessions.revokeByRole(name));
    const roleRoute = createRoleRoutes({
      roles,
      onDeleteRole,
      recordAdmin: (auth, row) => recorded.push({ auth, row }),
    });

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const gate = resolveRequestAuth(req, {
        sessions,
        cookieName: "omb_session",
        streamPath: "/api/events",
        url,
      });
      if (!gate.auth) return json(res, gate.status, { error: gate.error });
      const handled = await dispatchRoutes([roleRoute], {
        req,
        res,
        url,
        path: url.pathname,
        method: req.method ?? "GET",
        auth: gate.auth,
        json,
        readBody,
      });
      if (!handled) return json(res, 404, { error: "not found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      sessions.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const adminPair = sessions.openPairing({ scopes: ["admin", "client"], label: "Admin" });
    const adminEx = sessions.exchange({ code: adminPair.code, label: "Admin", source: "127.0.0.1" });
    if (!adminEx.ok) throw new Error("failed to issue admin session");

    const clientPair = sessions.openPairing({ role: "shop", label: "Shop Client" });
    const clientEx = sessions.exchange({ code: clientPair.code, label: "Shop Client", source: "127.0.0.1" });
    if (!clientEx.ok) throw new Error("failed to issue client session");

    return {
      baseUrl,
      roles,
      sessions,
      roleRoute,
      onDeleteRole,
      recorded,
      adminToken: adminEx.token,
      clientToken: clientEx.token,
    };
  }

  it("returns roles for admin and 403 for non-admin on GET /api/roles", async () => {
    const api = await startRoleApi();

    const adminRes = await fetch(`${api.baseUrl}/api/roles`, {
      headers: { authorization: `Bearer ${api.adminToken}` },
    });
    expect(adminRes.status).toBe(200);
    const adminBody = await adminRes.json() as { roles: Record<string, unknown> };
    expect(Object.keys(adminBody.roles)).toContain("admin");

    const clientRes = await fetch(`${api.baseUrl}/api/roles`, {
      headers: { authorization: `Bearer ${api.clientToken}` },
    });
    expect(clientRes.status).toBe(403);
    const clientBody = await clientRes.json() as { error: string };
    expect(typeof clientBody.error).toBe("string");
  });

  it("returns 400 JSON (not PASS/404) for invalid and reserved role names", async () => {
    const api = await startRoleApi();
    const validBody = JSON.stringify({
      scopes: ["client"],
      allowedBotIds: [BOT_SOCIAL],
      allowedPeerIds: [],
      mcpServers: "*",
    });

    const invalidPut = await fetch(`${api.baseUrl}/api/roles/INVALID`, {
      method: "PUT",
      headers: { authorization: `Bearer ${api.adminToken}`, "content-type": "application/json" },
      body: validBody,
    });
    expect(invalidPut.status).toBe(400);
    expect(await invalidPut.json()).toHaveProperty("error");

    const protoPut = await fetch(`${api.baseUrl}/api/roles/__proto__`, {
      method: "PUT",
      headers: { authorization: `Bearer ${api.adminToken}`, "content-type": "application/json" },
      body: validBody,
    });
    expect(protoPut.status).toBe(400);
    expect(await protoPut.json()).toHaveProperty("error");

    const ctorDelete = await fetch(`${api.baseUrl}/api/roles/constructor`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${api.adminToken}` },
    });
    expect(ctorDelete.status).toBe(400);
    expect(await ctorDelete.json()).toHaveProperty("error");

    // Directly verify route handler answers with 400 rather than returning PASS.
    let directStatus = 0;
    const directOut = await api.roleRoute({
      req: {} as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL("http://127.0.0.1/api/roles/INVALID"),
      path: "/api/roles/INVALID",
      method: "PUT",
      auth: { kind: "loopback", scopes: ["admin", "client"] },
      json: (_res, status) => { directStatus = status; },
      readBody: async () => ({}),
    });
    expect(directOut).not.toBe(PASS);
    expect(directStatus).toBe(400);
  });

  it("records role.create, role.update, and role.delete and invokes onDeleteRole with revokedSessions", async () => {
    const api = await startRoleApi();

    const createRes = await fetch(`${api.baseUrl}/api/roles/shop`, {
      method: "PUT",
      headers: { authorization: `Bearer ${api.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        description: "Shop initial",
        scopes: ["client"],
        allowedBotIds: [BOT_SOCIAL],
        allowedPeerIds: [BOT_VIDEO],
        mcpServers: "*",
      }),
    });
    expect(createRes.status).toBe(200);
    expect(api.recorded).toHaveLength(1);
    expect(api.recorded[0]!.row.action).toBe("role.create");
    expect(api.recorded[0]!.row.target).toEqual({ kind: "role", id: "shop", name: "shop" });
    expect(api.recorded[0]!.row.before).toBeUndefined();

    const updateRes = await fetch(`${api.baseUrl}/api/roles/shop`, {
      method: "PUT",
      headers: { authorization: `Bearer ${api.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        description: "Shop updated",
        scopes: ["client"],
        allowedBotIds: [BOT_SOCIAL, BOT_PURCHASING],
        allowedPeerIds: [BOT_VIDEO],
        mcpServers: ["ebay"],
      }),
    });
    expect(updateRes.status).toBe(200);
    expect(api.recorded).toHaveLength(2);
    expect(api.recorded[1]!.row.action).toBe("role.update");
    expect(api.recorded[1]!.row.before).toBeDefined();
    expect(api.recorded[1]!.row.after).toMatchObject({
      role: { description: "Shop updated", allowedBotIds: [BOT_SOCIAL, BOT_PURCHASING] },
    });

    const deleteRes = await fetch(`${api.baseUrl}/api/roles/shop`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${api.adminToken}` },
    });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ ok: true, revokedSessions: 1 });
    expect(api.onDeleteRole).toHaveBeenCalledWith("shop");
    expect(api.recorded).toHaveLength(3);
    expect(api.recorded[2]!.row.action).toBe("role.delete");
    expect(api.recorded[2]!.row.before).toBeDefined();
    expect(api.recorded[2]!.row.after).toEqual({ revokedSessions: 1 });
  });
});
