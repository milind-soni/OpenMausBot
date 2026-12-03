// A person's own Composio project already holds connected apps under Composio users this app did not make (the dashboard's
// `default`, the CLI's `pg-test-…`, their own ids). This computer uses them without connecting each app again, never on a
// server several people share, and never deletes or revokes the person's own accounts.
import { createServer, type Server } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppConfig } from "./config.ts";
import { DATA_DIR } from "./config.ts";
import * as composio from "./composio.ts";
import { forgetProjectAuthConfigs } from "./composio-project.ts";
import { forgetUserChoices } from "./composio-user-choice.ts";
import { DISCOVERY_PAGES, decideUser, discoverUsers, personalKeyRefusal, switchUser, userForSavedKey, usersState } from "./composio-users.ts";
import { createComposioUserRoutes } from "./routes/composio-users.ts";
import { createConfigRoutes, type ConfigRouteDeps } from "./routes/config.ts";

const KEY = "ak_existing";
const SECRET = "tok_SECRET_never_leaves";

interface FakeAccount {
  id: string;
  user_id?: string;
  status: string;
  toolkit: { slug: string };
  auth_config?: { id: string; is_composio_managed: boolean };
  updated_at: string;
}

let api: Server;
let accounts: FakeAccount[] = [];
let authConfigs: Array<Record<string, unknown>> = [];
let pageSize = 50;
let refuseLimits = false;
const accountQueries: URLSearchParams[] = [];
const sessions = new Map<string, Record<string, unknown>>();
const sessionPosts: Array<Record<string, unknown>> = [];
const deletes: string[] = [];
const configPatches: Array<{ id: string; body: unknown }> = [];
const links: Array<{ session: string; body: unknown }> = [];

function sessionAccounts(session: Record<string, unknown>): FakeAccount[] {
  const disabled = new Set(((session.toolkits as { disable?: string[] } | undefined)?.disable) ?? []);
  const pinned = (session.connected_accounts as Record<string, string[]> | undefined) ?? {};
  const named = (session.auth_configs as Record<string, string> | undefined) ?? {};
  return accounts.filter((account) => account.user_id === session.user_id && account.status === "ACTIVE"
    && !disabled.has(account.toolkit.slug)
    && (!pinned[account.toolkit.slug] || pinned[account.toolkit.slug]!.includes(account.id))
    && (!named[account.toolkit.slug] || account.auth_config?.id === named[account.toolkit.slug]));
}

beforeAll(async () => {
  api = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.headers["x-api-key"] !== KEY) return json(401, { error: { message: "invalid project key" } });
    const path = url.pathname.replace(/^\/api\/v3\.1/, "");
    if (req.method === "GET" && path === "/auth_configs") return json(200, { items: authConfigs });
    let m = /^\/auth_configs\/([\w-]+)$/.exec(path);
    if (m && req.method === "GET") {
      const config = authConfigs.find((item) => item.id === m![1]);
      return config ? json(200, config) : json(404, { error: { message: "no such auth config" } });
    }
    if (m && req.method === "PATCH") {
      configPatches.push({ id: m[1]!, body });
      const config = authConfigs.find((item) => item.id === m![1]);
      if (config) config.is_enabled_for_tool_router = body.is_enabled_for_tool_router;
      return json(200, {});
    }
    if (req.method === "GET" && path === "/connected_accounts") {
      accountQueries.push(url.searchParams);
      const users = url.searchParams.get("user_ids")?.split(",");
      const slugs = url.searchParams.get("toolkit_slugs")?.split(",");
      const matching = accounts.filter((account) => (!users || users.includes(account.user_id ?? "")) && (!slugs || slugs.includes(account.toolkit.slug)));
      const start = Number(url.searchParams.get("cursor") ?? 0);
      // What Composio sends carries the account's credentials; none of it may reach a client.
      const items = matching.slice(start, start + pageSize).map((account) => ({ ...account, state: { val: { access_token: SECRET } }, data: { access_token: SECRET } }));
      return json(200, { items, next_cursor: start + pageSize < matching.length ? String(start + pageSize) : null });
    }
    m = /^\/connected_accounts\/([\w-]+)$/.exec(path);
    if (m && req.method === "DELETE") {
      deletes.push(m[1]!);
      accounts = accounts.filter((account) => account.id !== m![1]);
      return json(200, {});
    }
    if (req.method === "POST" && path === "/tool_router/session") {
      if (refuseLimits && (body.toolkits || body.connected_accounts)) return json(400, { error: { message: "unknown field" } });
      const id = `trs_${sessions.size + 1}`;
      sessions.set(id, body);
      sessionPosts.push(body);
      return json(201, {
        session_id: id,
        mcp: { type: "http", url: `https://app.composio.dev/tool_router/v3/${id}/mcp` },
        config: { user_id: body.user_id, multi_account: body.multi_account, auth_configs: body.auth_configs ?? {} },
      });
    }
    m = /^\/tool_router\/session\/(trs_\d+)(\/toolkits|\/link)?$/.exec(path);
    const session = m ? sessions.get(m[1]!) : undefined;
    if (m && !session) return json(404, { error: { message: "no such session" } });
    if (m && session && !m[2] && req.method === "GET") {
      return json(200, { session_id: m[1], mcp: { type: "http", url: `https://app.composio.dev/tool_router/v3/${m[1]}/mcp` }, config: { user_id: session.user_id, multi_account: session.multi_account, auth_configs: session.auth_configs ?? {} } });
    }
    if (m && session && m[2] === "/toolkits") {
      const wanted = url.searchParams.get("toolkits")?.split(",");
      const seen = new Map<string, FakeAccount>();
      for (const account of sessionAccounts(session)) if (!seen.has(account.toolkit.slug)) seen.set(account.toolkit.slug, account);
      const items = [...seen.values()].filter((account) => !wanted || wanted.includes(account.toolkit.slug))
        .map((account) => ({ slug: account.toolkit.slug, connected_account: { id: account.id, status: account.status } }));
      return json(200, { items, next_cursor: null });
    }
    if (m && session && m[2] === "/link") {
      links.push({ session: m[1]!, body });
      return json(200, { redirect_url: "https://connect.composio.dev/link/fake" });
    }
    return json(404, { error: { message: "not found" } });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  process.env.OMB_COMPOSIO_API = `http://127.0.0.1:${(api.address() as { port: number }).port}/api/v3.1`;
});

afterAll(async () => {
  delete process.env.OMB_COMPOSIO_API;
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

beforeEach(() => {
  forgetProjectAuthConfigs();
  rmSync(join(DATA_DIR, "composio-users.json"), { force: true });
  rmSync(join(DATA_DIR, "composio-auth-configs.json"), { force: true });
  forgetUserChoices();
  accounts = [];
  authConfigs = [];
  pageSize = 50;
  refuseLimits = false;
  for (const list of [accountQueries, sessionPosts, deletes, configPatches, links]) list.length = 0;
  sessions.clear();
});

let made = 0;
const account = (user_id: string | undefined, slug: string, extra: Partial<FakeAccount> = {}): FakeAccount =>
  ({ id: `ca_${++made}`, ...(user_id ? { user_id } : {}), status: "ACTIVE", toolkit: { slug }, updated_at: `2026-11-${String(10 + (made % 18)).padStart(2, "0")}T00:00:00Z`, ...extra });

async function installed(userId: string): Promise<AppConfig> {
  const prepared = await composio.prepareProjectSession(KEY, { userId });
  return { composio: { ...prepared } };
}

const usedUsers = () => [...new Set(accountQueries.flatMap((query) => query.get("user_ids") ? [query.get("user_ids")!] : []))];

function routes(cfg: AppConfig, shared = false) {
  const switched: number[] = [];
  const handler = createComposioUserRoutes({
    cfg: () => cfg,
    shared: () => shared,
    mode: composio.connectionMode,
    state: usersState,
    switchUser,
    switched: () => { switched.push(1); },
  });
  const call = async (method: "GET" | "POST", body?: unknown) => {
    const replies: Array<{ status: number; body: unknown }> = [];
    await handler({
      req: {}, res: {}, url: new URL("http://host/api/connectors/composio-users"), path: "/api/connectors/composio-users", method, auth: {},
      json: (_res: unknown, status: number, value: unknown) => { replies.push({ status, body: value }); },
      readBody: async () => body,
    } as unknown as Parameters<typeof handler>[0]);
    return replies[0]!;
  };
  return { call, switched };
}

async function saveKeyThroughConfigRoute(key: string, current: AppConfig["composio"], shared = false) {
  const replies: Array<{ status: number; body: unknown }> = [];
  const deps = {
    sharedMembership: () => shared,
    cfg: { composio: current },
    hostedModels: false,
    cloudHome: false,
    store: { bots: [] },
    browserRuntime: { heldBy: () => false },
    providerConfigBusy: { get: () => false, set: () => undefined },
    localVmModeChangeBusy: { set: () => undefined },
    computerProviderConfigTransitions: { add: () => undefined, delete: () => undefined },
  } as unknown as ConfigRouteDeps;
  await createConfigRoutes(deps)({
    req: {}, res: {}, url: new URL("http://host/api/config"), path: "/api/config", method: "PUT", auth: {},
    json: (_res: unknown, status: number, body: unknown) => { replies.push({ status, body }); },
    readBody: async () => ({ composio: { apiKey: key } }),
  } as unknown as Parameters<ReturnType<typeof createConfigRoutes>>[0]).catch(() => undefined);
  return replies;
}

describe("one Composio user holds the project's apps", () => {
  it("is adopted when the key is saved, and its apps show connected with no sign-in here", async () => {
    accounts = [account("default", "gmail"), account("default", "github"), account("default", "slack", { status: "EXPIRED" })];
    const chosen = await userForSavedKey(KEY, undefined);
    expect(chosen).toEqual({ current: { userId: "default" }, discovered: true });
    expect(accountQueries[0]!.has("user_ids")).toBe(false);

    const cfg = await installed(chosen.current!.userId!);
    expect(sessionPosts.map((post) => post.user_id)).toEqual(["default"]);
    const inventory = await composio.connectedServicesInventory(cfg);
    expect(Object.entries(inventory.services).filter(([, state]) => state.connected).map(([slug]) => slug).sort()).toEqual(["github", "gmail"]);
    expect(links).toEqual([]);
    expect(usedUsers()).toEqual(["default"]);
  });

  it("is what the config route starts the Session with on a personal computer", async () => {
    accounts = [account("default", "gmail")];
    await saveKeyThroughConfigRoute(KEY, undefined);
    expect(sessionPosts.map((post) => post.user_id)).toEqual(["default"]);
  });

  it("is never looked for on a server several people share", async () => {
    accounts = [account("default", "gmail")];
    await saveKeyThroughConfigRoute(KEY, undefined, true);
    expect(accountQueries).toEqual([]);
    expect(sessionPosts.map((post) => post.user_id)).toEqual([expect.stringMatching(/^openmausbot_/u)]);
  });
});

describe("several Composio users hold apps", () => {
  it("adopts none, lists both with default first, and the one chosen is what every call uses", async () => {
    accounts = [account("pg-test-member", "notion"), account("pg-test-member", "linear"), account("pg-test-member", "figma"), account("default", "gmail")];
    const chosen = await userForSavedKey(KEY, undefined);
    expect(chosen).toEqual({ current: undefined, discovered: true });

    const cfg = await installed("openmausbot_this");
    const { call, switched } = routes(cfg);
    const listed = await call("GET");
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      available: true,
      current: { userId: "openmausbot_this", apps: [], foreign: false },
      others: [{ userId: "default", apps: ["gmail"], accounts: 1 }, { userId: "pg-test-member", apps: ["figma", "linear", "notion"], accounts: 3 }],
    });

    const picked = await call("POST", { userId: "pg-test-member" });
    expect(picked.status).toBe(200);
    expect(picked.body).toMatchObject({ current: { userId: "pg-test-member", apps: ["figma", "linear", "notion"], foreign: true }, previous: "openmausbot_this" });
    expect(switched).toHaveLength(1);
    expect(cfg.composio?.userId).toBe("pg-test-member");
    expect(sessionPosts.at(-1)!.user_id).toBe("pg-test-member");

    accountQueries.length = 0;
    await composio.connectedServicesInventory(cfg);
    await composio.connectionStatus(cfg, ["notion"]);
    await composio.authorizeService(cfg, "gmail");
    expect(usedUsers()).toEqual(["pg-test-member"]);
    expect(links.at(-1)!.session).toBe(cfg.composio?.sessionId);
    expect(sessions.get(cfg.composio!.sessionId!)!.user_id).toBe("pg-test-member");
  });

  it("refuses a user the project does not list, and a Team member's user", async () => {
    accounts = [account("default", "gmail"), account("omb_member_abc", "slack")];
    const cfg = await installed("openmausbot_this");
    const { call } = routes(cfg);
    expect((await call("GET")).body).toMatchObject({ others: [{ userId: "default" }] });
    expect((await call("POST", { userId: "omb_member_abc" })).status).toBe(400);
    expect((await call("POST", { userId: "someone" })).status).toBe(400);
    expect(cfg.composio?.userId).toBe("openmausbot_this");
  });

  it("switches back to the user it used before", async () => {
    accounts = [account("default", "gmail"), account("other", "slack")];
    const cfg = await installed("openmausbot_this");
    const { call } = routes(cfg);
    await call("POST", { userId: "default" });
    const back = await call("POST", { userId: "openmausbot_this" });
    expect(back.status).toBe(200);
    expect(cfg.composio?.userId).toBe("openmausbot_this");
    expect(back.body).toMatchObject({ current: { userId: "openmausbot_this", foreign: false }, previous: "default" });
    expect(deletes).toEqual([]);
  });
});

describe("an installation whose own user already has apps", () => {
  it("keeps it when the key is saved again, while the others stay offered in Settings", async () => {
    accounts = [account("openmausbot_mine", "gmail"), account("default", "slack")];
    const current = { apiKey: KEY, userId: "openmausbot_mine" };
    expect(await userForSavedKey(KEY, current)).toEqual({ current, discovered: true });
    const cfg = await installed("openmausbot_mine");
    expect((await routes(cfg).call("GET")).body).toMatchObject({ current: { userId: "openmausbot_mine", apps: ["gmail"] }, others: [{ userId: "default" }] });
  });

  it("prefers the one earlier installation of this app over the person's other users", () => {
    const users = [{ userId: "default", apps: ["gmail"], accounts: 1, overCap: [] }, { userId: "openmausbot_earlier", apps: ["slack"], accounts: 1, overCap: [] }];
    expect(decideUser({ users, truncated: false, unattributed: 0 }, "openmausbot_new")).toEqual({ kind: "adopt", userId: "openmausbot_earlier" });
    expect(decideUser({ users: users.slice(0, 1), truncated: true, unattributed: 0 }, undefined)).toEqual({ kind: "ask" });
    expect(decideUser({ users: users.slice(0, 1), truncated: false, unattributed: 2 }, undefined)).toEqual({ kind: "ask" });
  });
});

describe("removing an app that belongs to the person's own Composio user", () => {
  it("stops this computer using it, keeps it in Composio, and a new Session leaves it out", async () => {
    accounts = [account("default", "gmail"), account("default", "slack")];
    const cfg = await installed("default");
    const before = cfg.composio!.sessionId;

    expect(await composio.removeService(cfg, "slack")).toEqual({ removed: 1, kept: true });
    expect(deletes).toEqual([]);
    const inventory = await composio.connectedServicesInventory(cfg);
    expect(Object.keys(inventory.services)).toEqual(["gmail"]);
    expect(cfg.composio!.sessionId).not.toBe(before);
    expect(sessionPosts.at(-1)).toMatchObject({ user_id: "default", toolkits: { disable: ["slack"] } });
    expect((await routes(cfg).call("GET")).body).toMatchObject({ current: { apps: ["gmail"] } });

    await composio.authorizeService(cfg, "slack", "work");
    expect(sessionPosts.at(-1)!.toolkits).toBeUndefined();
    expect(deletes).toEqual([]);
  });

  it("takes out one of several accounts and pins the rest", async () => {
    const work = account("default", "gmail", { alias: "work" } as Partial<FakeAccount>), home = account("default", "gmail");
    accounts = [work, home];
    const cfg = await installed("default");
    expect((await composio.connectionStatus(cfg, ["gmail"])).gmail!.accounts).toHaveLength(2);

    expect(await composio.removeAccount(cfg, "gmail", home.id)).toEqual({ removed: 1, kept: true });
    expect(deletes).toEqual([]);
    const status = await composio.connectionStatus(cfg, ["gmail"]);
    expect(status.gmail!.accounts?.map((item) => item.id)).toEqual([work.id]);
    expect(sessionPosts.at(-1)).toMatchObject({ connected_accounts: { gmail: [work.id] } });
  });

  it("still revokes an account of this app's own user, as before", async () => {
    const slack = account("openmausbot_mine", "slack");
    accounts = [slack];
    const cfg = await installed("openmausbot_mine");
    expect(await composio.removeService(cfg, "slack")).toEqual({ removed: 1 });
    expect(deletes).toEqual([slack.id]);
  });

  it("never deletes a dead account of the person's own user when a new link reuses its name", async () => {
    accounts = [account("default", "gmail", { alias: "work", status: "EXPIRED" } as Partial<FakeAccount>)];
    const cfg = await installed("default");
    await composio.authorizeService(cfg, "gmail", "work");
    expect(deletes).toEqual([]);
    expect(links.at(-1)!.body).toEqual({ toolkit: "gmail", alias: expect.stringMatching(/^work-[0-9a-f]{5}$/u) });
  });

  it("does not let a bot remove the person's own accounts, while this app's own users keep that", async () => {
    await installed("default");
    await installed("openmausbot_mine");
    expect(sessionPosts.map((post) => [post.user_id, (post.manage_connections as { enable_connection_removal: boolean }).enable_connection_removal]))
      .toEqual([["default", false], ["openmausbot_mine", true]]);
  });

  it("keeps using the app, and says so, when Composio refuses a Session that leaves it out", async () => {
    accounts = [account("default", "gmail"), account("default", "slack")];
    const cfg = await installed("default");
    refuseLimits = true;
    await expect(composio.removeService(cfg, "slack")).rejects.toThrow(/would not leave slack out of this computer's Session, so it is still in use here/u);
    expect(deletes).toEqual([]);
    const inventory = await composio.connectedServicesInventory(cfg);
    expect(Object.keys(inventory.services).sort()).toEqual(["gmail", "slack"]);
  });
});

describe("an app connected with the person's own auth config", () => {
  it("is named in this computer's Sessions, with Tool Router turned on for it, after the switch", async () => {
    authConfigs = [
      { id: "ac_own_xero", type: "custom", status: "ENABLED", is_composio_managed: false, is_enabled_for_tool_router: false, created_at: "2026-01-01", toolkit: { slug: "xero" } },
      { id: "ac_newer_xero", type: "custom", status: "ENABLED", is_composio_managed: false, is_enabled_for_tool_router: true, created_at: "2026-06-01", toolkit: { slug: "xero" } },
    ];
    accounts = [account("default", "xero", { auth_config: { id: "ac_own_xero", is_composio_managed: false } }), account("other", "gmail")];
    const cfg = await installed("openmausbot_this");
    const { call } = routes(cfg);
    const switched = await call("POST", { userId: "default" });
    expect(switched.body).not.toHaveProperty("unaligned");
    expect(configPatches).toEqual([{ id: "ac_own_xero", body: { type: "custom", is_enabled_for_tool_router: true } }]);
    expect(sessionPosts.at(-1)).toMatchObject({ user_id: "default", auth_configs: { xero: "ac_own_xero" } });
    const inventory = await composio.connectedServicesInventory(cfg);
    expect(inventory.services.xero?.connected).toBe(true);
  });
});

describe("limits", () => {
  it("says when a user has more accounts of one app than a Session may use", async () => {
    accounts = Array.from({ length: 11 }, () => account("default", "gmail"));
    const cfg = await installed("openmausbot_this");
    expect((await routes(cfg).call("GET")).body).toMatchObject({ others: [{ userId: "default", overCap: ["gmail"], accounts: 11 }] });
  });

  it("reads a bounded number of pages, and adopts no one from a listing it cut short", async () => {
    pageSize = 2;
    accounts = Array.from({ length: 2 * DISCOVERY_PAGES + 6 }, (_, n) => account("default", `app${n}`));
    const discovery = await discoverUsers(KEY);
    expect(accountQueries).toHaveLength(DISCOVERY_PAGES);
    expect(discovery.truncated).toBe(true);
    expect((await userForSavedKey(KEY, undefined)).current).toBeUndefined();
  });

  it("offers no user Composio did not name, or whose id it could not name back, and says some went unlisted", async () => {
    accounts = [account(undefined, "gmail"), account("a,b", "slack"), account("default", "notion")];
    const discovery = await discoverUsers(KEY);
    expect(discovery.users.map((user) => user.userId)).toEqual(["default"]);
    expect(discovery.unattributed).toBe(2);
    expect((await userForSavedKey(KEY, undefined)).current).toBeUndefined();
    const cfg = await installed("openmausbot_this");
    expect((await routes(cfg).call("GET")).body).toMatchObject({ unattributed: true, others: [{ userId: "default" }] });
  });

  it("never sends an account's credentials to the client", async () => {
    accounts = [account("default", "gmail"), account("other", "slack")];
    const cfg = await installed("openmausbot_this");
    const { call } = routes(cfg);
    for (const reply of [await call("GET"), await call("POST", { userId: "default" })]) {
      const text = JSON.stringify(reply.body);
      expect(text).not.toContain(SECRET);
      expect(text).not.toMatch(/ca_\d/u);
      expect(Object.keys(reply.body as object).sort()).toEqual(expect.arrayContaining(["available", "current", "others", "truncated"]));
    }
  });
});

describe("where it is off", () => {
  it("refuses on a server several people share, before any call to Composio", async () => {
    accounts = [account("default", "gmail")];
    const cfg = await installed("openmausbot_this");
    accountQueries.length = 0;
    const { call } = routes(cfg, true);
    expect((await call("GET")).status).toBe(403);
    expect((await call("POST", { userId: "default" })).status).toBe(403);
    expect(accountQueries).toEqual([]);
    expect(cfg.composio?.userId).toBe("openmausbot_this");
  });

  it("says nothing with the managed connection service", async () => {
    composio.setManagedBrokerAccess({ url: "https://broker.test/users", token: "b".repeat(64) });
    try {
      const { call } = routes({});
      expect(await call("GET")).toEqual({ status: 200, body: { available: false } });
      expect(accountQueries).toEqual([]);
    } finally {
      composio.setManagedBrokerAccess(null);
    }
  });

  it("explains a personal Composio key instead of saving it", async () => {
    expect(personalKeyRefusal("uak_personal")).toMatch(/Composio Connect/u);
    expect(personalKeyRefusal(KEY)).toBeNull();
    const replies = await saveKeyThroughConfigRoute("uak_personal", undefined);
    expect(replies).toEqual([{ status: 400, body: { error: expect.stringMatching(/personal Composio key/u), code: "composio_personal_key" } }]);
    expect(sessionPosts).toEqual([]);
  });
});
