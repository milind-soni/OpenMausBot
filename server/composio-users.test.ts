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
import { DISCOVERY_PAGES, DISCOVERY_TTL_MS, decideUser, discoverUsers, forgetDiscoveries, offersChoice, sharedProject, rediscoverUser, switchUser, userForSavedKey, usersState } from "./composio-users.ts";
import { saveConfig } from "./config.ts";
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
  /** Composio API v3.1 `experimental.account_type`; the listing returns PRIVATE ones only unless `account_type` says otherwise. */
  experimental?: { account_type: "PRIVATE" | "SHARED" };
}

let api: Server;
let accounts: FakeAccount[] = [];
let authConfigs: Array<Record<string, unknown>> = [];
let pageSize = 50;
let refuseLimits = false;
let holdAccounts: Promise<void> | null = null;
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
      if (holdAccounts) await holdAccounts;
      const users = url.searchParams.get("user_ids")?.split(",");
      const slugs = url.searchParams.get("toolkit_slugs")?.split(",");
      const kind = url.searchParams.get("account_type") ?? "PRIVATE";
      const matching = accounts.filter((account) => (!users || users.includes(account.user_id ?? "")) && (!slugs || slugs.includes(account.toolkit.slug))
        && (kind === "ALL" || (account.experimental?.account_type ?? "PRIVATE") === kind));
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
  forgetDiscoveries();
  accounts = [];
  authConfigs = [];
  pageSize = 50;
  refuseLimits = false;
  holdAccounts = null;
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

function routes(cfg: AppConfig, shared: boolean | (() => boolean) = false) {
  const switched: number[] = [];
  const isShared = typeof shared === "function" ? shared : () => shared;
  const handler = createComposioUserRoutes({
    cfg: () => cfg,
    shared: isShared,
    mode: composio.connectionMode,
    state: usersState,
    switchUser: (current, userId) => switchUser(current, userId, { shared: isShared }),
    rediscover: (current) => rediscoverUser(current, { shared: isShared }),
    switched: () => { switched.push(1); },
  });
  const call = async (method: "GET" | "POST", body?: unknown, path = "/api/connectors/composio-users") => {
    const replies: Array<{ status: number; body: unknown }> = [];
    await handler({
      req: {}, res: {}, url: new URL(`http://host${path}`), path, method, auth: {},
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
    composioProjectShared: () => shared,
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
  it("guesses none at a key save, lists each with its apps, and the one chosen is what every call uses", async () => {
    accounts = [account("pg-test-member", "notion"), account("pg-test-member", "linear"), account("pg-test-member", "figma"), account("default", "gmail")];
    expect(await userForSavedKey(KEY, undefined)).toEqual({ current: undefined, discovered: true });
    accounts.push(account("pg-test-other", "slack"));
    forgetDiscoveries();

    const cfg = await installed("openmausbot_this");
    const { call, switched } = routes(cfg);
    const listed = await call("GET");
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      available: true,
      current: { userId: "openmausbot_this", apps: [], foreign: false },
      others: [{ userId: "pg-test-member", apps: ["figma", "linear", "notion"], accounts: 3 }, { userId: "default", apps: ["gmail"], accounts: 1 }, { userId: "pg-test-other" }],
      choose: true,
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
    const owner = composio.connectionsOwner(cfg);
    await call("POST", { userId: "default" });
    expect(composio.connectionsOwner(cfg)).not.toBe(owner);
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

  it("adopts no one while several users hold apps, and only from a complete listing", () => {
    const users = [{ userId: "pg-test-1", apps: ["gmail"], accounts: 1, overCap: [] }, { userId: "openmausbot_earlier", apps: ["slack"], accounts: 1, overCap: [] }];
    expect(decideUser({ users, truncated: false, unattributed: 0 }, "openmausbot_new")).toEqual({ kind: "ask" });
    expect(decideUser({ users: users.slice(0, 1), truncated: false, unattributed: 0 }, "openmausbot_new")).toEqual({ kind: "adopt", userId: "pg-test-1" });
    expect(decideUser({ users: users.slice(0, 1), truncated: true, unattributed: 0 }, undefined)).toEqual({ kind: "ask" });
    expect(decideUser({ users: users.slice(0, 1), truncated: false, unattributed: 2 }, undefined)).toEqual({ kind: "ask" });
  });
});

describe("the dashboard's user, default", () => {
  const listed = (...ids: string[]) => ids.map((userId) => ({ userId, apps: ["gmail"], accounts: 1, overCap: [] }));

  it("is no more preferred than any other user that holds apps", () => {
    expect(decideUser({ users: listed("default", "openmausbot_earlier", "pg-test-1"), truncated: false, unattributed: 0 }, undefined)).toEqual({ kind: "ask" });
    expect(decideUser({ users: listed("default"), truncated: true, unattributed: 4 }, undefined)).toEqual({ kind: "ask" });
    expect(decideUser({ users: listed("default"), truncated: false, unattributed: 0 }, undefined)).toEqual({ kind: "adopt", userId: "default" });
  });

  it("never replaces a current user that holds apps, one the person picked, or one whose apps a cut-short listing may have missed", () => {
    expect(decideUser({ users: listed("default", "openmausbot_mine"), truncated: false, unattributed: 0 }, "openmausbot_mine")).toEqual({ kind: "keep" });
    expect(decideUser({ users: listed("default"), truncated: false, unattributed: 0 }, "openmausbot_mine", "openmausbot_mine")).toEqual({ kind: "keep" });
    expect(decideUser({ users: listed("default"), truncated: true, unattributed: 0 }, "openmausbot_mine")).toEqual({ kind: "ask" });
    expect(decideUser({ users: listed("default"), truncated: false, unattributed: 1 }, "openmausbot_mine")).toEqual({ kind: "ask" });
  });

  it("asks on the Apps page only while other users hold apps and the person has not picked the current one", () => {
    const users = listed("default", "openmausbot_mine");
    expect(offersChoice({ users }, "openmausbot_mine", undefined)).toBe(true);
    expect(offersChoice({ users }, "openmausbot_mine", "openmausbot_mine")).toBe(false);
    expect(offersChoice({ users }, "default", undefined)).toBe(false);
    expect(offersChoice({ users: listed("default", "pg-test-1") }, "openmausbot_empty", undefined)).toBe(true);
    expect(offersChoice({ users: listed("openmausbot_mine") }, "openmausbot_mine", undefined)).toBe(false);
  });

  it("is not picked at a key save while another user holds apps too", async () => {
    accounts = [account("default", "gmail"), account("openmausbot_earlier", "slack")];
    const replies = await saveKeyThroughConfigRoute(KEY, undefined);
    expect(replies[0]?.status).not.toBe(400);
    expect(sessionPosts.map((post) => post.user_id)).toEqual([expect.stringMatching(/^openmausbot_/u)]);
  });

  it("is listed on the Apps page with its apps beside the others, and one click switches, keeping the old one to go back to", async () => {
    accounts = [account("openmausbot_mine", "slack"), account("default", "gmail"), account("default", "github"), account("pg-test-1", "notion")];
    const cfg = await installed("openmausbot_mine");
    const { call, switched } = routes(cfg);
    const opened = await call("POST", undefined, "/api/connectors/composio-users/refresh");
    expect(opened.body).toMatchObject({
      current: { userId: "openmausbot_mine", apps: ["slack"] },
      others: [{ userId: "default", apps: ["github", "gmail"], accounts: 2 }, { userId: "pg-test-1", apps: ["notion"], accounts: 1 }],
      choose: true,
    });
    expect(cfg.composio?.userId).toBe("openmausbot_mine");
    expect(switched).toEqual([]);
    const used = await call("POST", { userId: "default" });
    expect(used.body).toMatchObject({ current: { userId: "default", apps: ["github", "gmail"] }, previous: "openmausbot_mine", choose: false });
    expect(accounts.filter((held) => held.user_id === "openmausbot_mine")).toHaveLength(1);
    expect(deletes).toEqual([]);
  });

  it("is offered, never switched to, when the Apps page opens after apps were connected on the dashboard, and used once chosen", async () => {
    const cfg = await installed("openmausbot_empty");
    const { call, switched } = routes(cfg);
    expect((await call("POST", undefined, "/api/connectors/composio-users/refresh")).body).toMatchObject({ current: { userId: "openmausbot_empty", apps: [] } });
    accounts = [account("default", "gmail")];
    forgetDiscoveries();
    const opened = await call("POST", undefined, "/api/connectors/composio-users/refresh");
    expect(opened.body).toMatchObject({ current: { userId: "openmausbot_empty", apps: [] }, others: [{ userId: "default", apps: ["gmail"] }], choose: true });
    expect(opened.body).not.toHaveProperty("adopted");
    expect(cfg.composio?.userId).toBe("openmausbot_empty");
    expect(switched).toEqual([]);
    expect((await call("POST", { userId: "default" })).status).toBe(200);
    expect(cfg.composio?.userId).toBe("default");
    expect(switched).toEqual([1]);
  });
});

describe("an install upgraded from v0.1.195", () => {
  it("keeps its own Composio user with no apps at every restart read and Apps open, while another user holds the only apps", async () => {
    accounts = [account("someone-else", "gmail"), account("someone-else", "slack")];
    const cfg = await installed("openmausbot_mine");
    sessionPosts.length = 0;
    for (let open = 0; open < 3; open += 1) {
      forgetDiscoveries();
      const state = await rediscoverUser(cfg);
      expect(state.current.userId).toBe("openmausbot_mine");
      expect(state.choose).toBe(true);
    }
    expect(cfg.composio?.userId).toBe("openmausbot_mine");
    expect(sessionPosts).toEqual([]);
    expect(usedUsers()).not.toContain("someone-else");
  });
});

describe("a switch", () => {
  it("counts as a connection change, so a routine's next check looks at the apps it brought", async () => {
    accounts = [account("default", "gmail")];
    const { call } = routes(await installed("openmausbot_mine"));
    const before = composio.connectionChanges();
    expect((await call("POST", { userId: "default" })).status).toBe(200);
    expect(composio.connectionChanges()).toBeGreaterThan(before);
  });

  it("is not undone by the next Apps refresh after the person switches back to a user with no apps", async () => {
    accounts = [account("default", "gmail")];
    const cfg = await installed("openmausbot_empty");
    const { call } = routes(cfg);
    expect((await call("POST", { userId: "default" })).status).toBe(200);
    expect(cfg.composio?.userId).toBe("default");
    expect((await call("POST", { userId: "openmausbot_empty" })).status).toBe(200);
    forgetUserChoices();
    forgetDiscoveries();
    const opened = await call("POST", undefined, "/api/connectors/composio-users/refresh");
    expect(opened.body).not.toHaveProperty("adopted");
    expect(cfg.composio?.userId).toBe("openmausbot_empty");
  });

  it("reads shared accounts, and keeps a current user that holds only a shared one", async () => {
    accounts = [account("default", "gmail"), account("openmausbot_mine", "slack", { experimental: { account_type: "SHARED" } })];
    const cfg = await installed("openmausbot_mine");
    await rediscoverUser(cfg);
    expect(accountQueries.find((query) => !query.has("user_ids"))?.get("account_type")).toBe("ALL");
    expect(cfg.composio?.userId).toBe("openmausbot_mine");
  });

  it("is never saved when another key was saved while it waited on Composio", async () => {
    accounts = [account("default", "gmail")];
    const cfg = await installed("openmausbot_empty");
    let release!: () => void;
    holdAccounts = new Promise<void>((resolve) => { release = resolve; });
    const pending = switchUser(cfg, "default");
    await new Promise((resolve) => setTimeout(resolve, 20));
    saveConfig({ composio: { apiKey: "ak_newer", userId: "openmausbot_newer", sessionId: "trs_newer" } });
    cfg.composio = { apiKey: "ak_newer", userId: "openmausbot_newer", sessionId: "trs_newer" };
    holdAccounts = null;
    release();
    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(cfg.composio).toEqual({ apiKey: "ak_newer", userId: "openmausbot_newer", sessionId: "trs_newer" });
  });

  it("runs one at a time, each from the user the one before left", async () => {
    accounts = [account("default", "gmail"), account("pg-test-1", "slack")];
    const cfg = await installed("openmausbot_this");
    const first = switchUser(cfg, "default");
    const second = switchUser(cfg, "pg-test-1");
    await expect(first).resolves.toMatchObject({ current: { userId: "default" } });
    await expect(second).resolves.toMatchObject({ current: { userId: "pg-test-1" }, previous: "default" });
    expect(cfg.composio?.userId).toBe("pg-test-1");
  });

  it("is not saved when the server became one several people sign in to while it waited on Composio", async () => {
    accounts = [account("default", "gmail")];
    const cfg = await installed("openmausbot_empty");
    let shared = false;
    let release!: () => void;
    holdAccounts = new Promise<void>((resolve) => { release = resolve; });
    const pending = routes(cfg, () => shared).call("POST", { userId: "default" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    shared = true;
    holdAccounts = null;
    release();
    expect((await pending).status).toBe(403);
    expect(cfg.composio?.userId).toBe("openmausbot_empty");
  });
});

describe("discovery", () => {
  it("is read at most once per few minutes by startup and the Apps page, and afresh by a key save or a switch", async () => {
    accounts = [account("default", "gmail")];
    await discoverUsers(KEY, { now: 1_000 });
    await discoverUsers(KEY, { now: 1_000 + DISCOVERY_TTL_MS - 1 });
    expect(accountQueries).toHaveLength(1);
    await discoverUsers(KEY, { now: 1_000 + DISCOVERY_TTL_MS });
    expect(accountQueries).toHaveLength(2);
    await userForSavedKey(KEY, undefined);
    expect(accountQueries.length).toBeGreaterThan(2);
  });

  it("keeps no failed read", async () => {
    await expect(discoverUsers("ak_wrong")).rejects.toThrow();
    accounts = [account("default", "gmail")];
    await expect(discoverUsers("ak_wrong")).rejects.toThrow();
    expect((await discoverUsers(KEY)).users.map((user) => user.userId)).toEqual(["default"]);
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

  it("does not let a bot remove any account, the person's own or this app's own users'", async () => {
    await installed("default");
    await installed("openmausbot_mine");
    expect(sessionPosts.map((post) => [post.user_id, (post.manage_connections as { enable_connection_removal: boolean }).enable_connection_removal]))
      .toEqual([["default", false], ["openmausbot_mine", false]]);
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
    accounts = Array.from({ length: 2 * DISCOVERY_PAGES + 6 }, (_, n) => account("pg-test-1", `app${n}`));
    const discovery = await discoverUsers(KEY);
    expect(accountQueries).toHaveLength(DISCOVERY_PAGES);
    expect(discovery.truncated).toBe(true);
    expect((await userForSavedKey(KEY, undefined)).current).toBeUndefined();
  });

  it("offers no user Composio did not name, or whose id it could not name back, and says some went unlisted", async () => {
    accounts = [account(undefined, "gmail"), account("a,b", "slack"), account("pg-test-1", "notion")];
    const discovery = await discoverUsers(KEY);
    expect(discovery.users.map((user) => user.userId)).toEqual(["pg-test-1"]);
    expect(discovery.unattributed).toBe(2);
    expect((await userForSavedKey(KEY, undefined)).current).toBeUndefined();
    const cfg = await installed("openmausbot_this");
    expect((await routes(cfg).call("GET")).body).toMatchObject({ unattributed: true, others: [{ userId: "pg-test-1" }] });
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
  it("counts a server with a second admin, or an admin for a whole domain, as shared", () => {
    expect(sharedProject(false, { admins: ["boss@example.test"], members: [] })).toBe(false);
    expect(sharedProject(false, { admins: ["boss@example.test", "cto@example.test"], members: [] })).toBe(true);
    expect(sharedProject(false, { admins: ["@example.test"], members: [] })).toBe(true);
    expect(sharedProject(true, { admins: [], members: [] })).toBe(true);
  });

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

  it("refuses a key with a line break without echoing it, in a save, a refresh and a switch", async () => {
    const broken = "ak_secret_part\nX-Injected: 1";
    const replies = await saveKeyThroughConfigRoute(broken, undefined);
    expect(replies).toEqual([{ status: 400, body: { error: expect.stringMatching(/line break/u) } }]);
    const { call } = routes({ composio: { apiKey: broken, userId: "openmausbot_this" } });
    for (const reply of [await call("POST", undefined, "/api/connectors/composio-users/refresh"), await call("POST", { userId: "default" }), await call("GET")]) {
      expect(reply.status).toBe(400);
      expect(JSON.stringify(reply.body)).not.toContain("secret_part");
    }
    expect(accountQueries).toEqual([]);
  });
});
