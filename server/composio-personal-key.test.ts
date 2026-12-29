// A personal Composio key (uak_) opens the person's own Composio For You apps, the ones composio.dev shows them: the same
// connections both ways, never another person's, and never on a server several people share. The fake below answers
// the routes Composio's own CLI uses for it (API v3.1, Dec 2026), with the headers each one needs.
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppConfig } from "./config.ts";
import { DATA_DIR, saveConfig } from "./config.ts";
import * as composio from "./composio.ts";
import { forgetProjectAuthConfigs } from "./composio-project.ts";
import { projectApiKey } from "./composio-session.ts";
import { forgetUserChoices } from "./composio-user-choice.ts";
import { choosePersonalOrganization, forgetDiscoveries, personalOrganizations, rediscoverUser, resolvePersonalKey, switchUser, usersState } from "./composio-users.ts";
import { createComposioUserRoutes } from "./routes/composio-users.ts";
import { createConfigRoutes, type ConfigRouteDeps } from "./routes/config.ts";

const ALICE = "uak_alice_personal";
const BOB = "uak_bob_personal";
const TWO_ORGS = "uak_two_orgs";
const NO_ORG = "uak_no_org";
const EXPIRED = "uak_expired";
const PROJECT_KEY = "ak_platform";

interface ForYou { orgId: string; orgName: string; projectId: string; userId: string }
const people: Record<string, ForYou[]> = {
  [ALICE]: [{ orgId: "org_acme", orgName: "Acme", projectId: "pr_acme_you", userId: "cu_alice" }],
  [BOB]: [{ orgId: "org_acme", orgName: "Acme", projectId: "pr_acme_you", userId: "cu_bob" }],
  [TWO_ORGS]: [
    { orgId: "org_home", orgName: "Home", projectId: "pr_home_you", userId: "cu_two_home" },
    { orgId: "org_work", orgName: "Work", projectId: "pr_work_you", userId: "cu_two_work" },
  ],
  [NO_ORG]: [],
};

interface FakeAccount { id: string; project: string; user_id: string; status: string; toolkit: { slug: string }; updated_at: string }

/** The organization a key's own session is in, when it has a developer project there. */
let defaultOrg: Record<string, string> = {};
let api: Server;
let origin = "";
let accounts: FakeAccount[] = [];
let pageSize = 50;
const calls: Array<{ method: string; path: string; headers: IncomingHttpHeaders; query: URLSearchParams }> = [];
const sessions = new Map<string, { project: string; body: Record<string, unknown> }>();
const links: Array<{ session: string; toolkit: string }> = [];
const deletes: string[] = [];

const forYouOf = (headers: IncomingHttpHeaders): ForYou | null => {
  if (headers["x-api-key"]) return null;
  const key = String(headers["x-user-api-key"] ?? "");
  return people[key]?.find((one) => one.orgId === headers["x-org-id"] && one.projectId === headers["x-project-id"]) ?? null;
};

beforeAll(async () => {
  api = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    const path = url.pathname.replace(/^\/api\/v3(\.1)?/, "");
    calls.push({ method: req.method ?? "", path, headers: req.headers, query: url.searchParams });
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const key = String(req.headers["x-user-api-key"] ?? "");
    if (req.headers["x-api-key"] === PROJECT_KEY) {
      if (req.method === "POST" && path === "/tool_router/session") {
        const id = `trs_p${sessions.size + 1}`;
        sessions.set(id, { project: "platform", body });
        return json(201, { session_id: id, mcp: { type: "http", url: `${origin}/mcp/${id}` }, config: { user_id: body.user_id, multi_account: body.multi_account } });
      }
      if (path === "/connected_accounts" || path === "/auth_configs") return json(200, { items: [], next_cursor: null });
      return json(404, { error: { message: "not found" } });
    }
    if (key === EXPIRED || (key && !people[key])) return json(401, { error: { message: "invalid user api key" } });
    if (req.method === "GET" && path === "/auth/session/info") {
      const own = defaultOrg[key];
      return json(200, { project: own ? { nano_id: `pr_dev_${own}`, org: { id: own, name: own } } : null, org_member: { id: `om_${key}` }, api_key: null });
    }
    if (req.method === "GET" && path === "/org/list") {
      const all = people[key]!.map((one) => ({ id: one.orgId, name: one.orgName, created_at: "2026-01-01", updated_at: "2026-01-01" }));
      const start = Number(url.searchParams.get("cursor") ?? 0);
      return json(200, { organizations: all.slice(start, start + 1), next_cursor: start + 1 < all.length ? String(start + 1) : null, total_pages: all.length, current_page: start + 1, total_items: all.length });
    }
    if (req.method === "POST" && path === "/org/consumer/project/resolve") {
      const one = people[key]?.find((org) => org.orgId === req.headers["x-org-id"]);
      if (!one) return json(403, { error: { message: "not a member of this organization" } });
      return json(200, { project_id: `id_${one.projectId}`, project_nano_id: one.projectId, project_name: "For You", org_id: one.orgId, project_type: "CONSUMER", config: { consumer_experience_enabled: true, enhanced_controls: false, enable_instant: false }, consumer_user_id: one.userId, user_id: `u_${key}` });
    }
    const you = forYouOf(req.headers);
    if (!you) return json(401, { error: { message: "missing or wrong scope" } });
    if (req.method === "GET" && path === "/connected_accounts") {
      const users = url.searchParams.get("user_ids")?.split(",");
      const slugs = url.searchParams.get("toolkit_slugs")?.split(",");
      const matching = accounts.filter((account) => account.project === you.projectId && (!users || users.includes(account.user_id)) && (!slugs || slugs.includes(account.toolkit.slug)));
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const items = matching.slice(start, start + pageSize).map(({ project: _project, ...account }) => ({ ...account, data: { access_token: "tok_SECRET" } }));
      return json(200, { items, next_cursor: start + pageSize < matching.length ? String(start + pageSize) : null });
    }
    let m = /^\/connected_accounts\/([\w-]+)$/.exec(path);
    if (m && req.method === "DELETE") {
      const target = accounts.find((account) => account.id === m![1] && account.project === you.projectId);
      if (!target) return json(404, { error: { message: "no such account" } });
      deletes.push(target.id);
      accounts = accounts.filter((account) => account !== target);
      return json(200, {});
    }
    if (req.method === "GET" && path === "/toolkits") return json(200, { items: [{ slug: "gmail", name: "Gmail", meta: { description: "Mail", logo: "" } }], next_cursor: null });
    if (req.method === "POST" && path === "/tool_router/session") {
      if (body.user_id !== you.userId) return json(403, { error: { message: "user_id is not this person's" } });
      const id = `trs_${sessions.size + 1}`;
      sessions.set(id, { project: you.projectId, body });
      return json(201, { session_id: id, mcp: { type: "http", url: `${origin}/mcp/${id}` }, config: { user_id: body.user_id, multi_account: body.multi_account } });
    }
    m = /^\/tool_router\/session\/(trs_\d+)(\/toolkits|\/link)?$/.exec(path);
    const session = m ? sessions.get(m[1]!) : undefined;
    if (m && (!session || session.project !== you.projectId)) return json(404, { error: { message: "no such session" } });
    if (m && session && !m[2] && req.method === "GET") {
      return json(200, { session_id: m[1], mcp: { type: "http", url: `${origin}/mcp/${m[1]}` }, config: { user_id: session.body.user_id, multi_account: session.body.multi_account } });
    }
    if (m && session && m[2] === "/toolkits") {
      const wanted = url.searchParams.get("toolkits")?.split(",");
      const seen = new Map<string, FakeAccount>();
      for (const account of accounts) {
        if (account.project === you.projectId && account.user_id === session.body.user_id && account.status === "ACTIVE" && !seen.has(account.toolkit.slug)) seen.set(account.toolkit.slug, account);
      }
      const items = [...seen.values()].filter((account) => !wanted || wanted.includes(account.toolkit.slug))
        .map((account) => ({ slug: account.toolkit.slug, connected_account: { id: account.id, status: account.status } }));
      return json(200, { items, next_cursor: null });
    }
    if (m && session && m[2] === "/link") {
      links.push({ session: m[1]!, toolkit: String(body.toolkit) });
      return json(200, { redirect_url: `https://connect.composio.dev/link/${String(body.toolkit)}` });
    }
    m = /^\/mcp\/(trs_\d+)$/.exec(url.pathname);
    if (m) return json(200, { jsonrpc: "2.0", id: body.id ?? 1, result: { tools: [] } });
    return json(404, { error: { message: "not found" } });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  process.env.OMB_COMPOSIO_API = `${origin}/api/v3.1`;
  process.env.OMB_COMPOSIO_TOOLKITS_API = `${origin}/api/v3`;
});

afterAll(async () => {
  delete process.env.OMB_COMPOSIO_API;
  delete process.env.OMB_COMPOSIO_TOOLKITS_API;
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

beforeEach(() => {
  forgetProjectAuthConfigs();
  forgetUserChoices();
  forgetDiscoveries();
  rmSync(join(DATA_DIR, "config.json"), { force: true });
  rmSync(join(DATA_DIR, "composio-users.json"), { force: true });
  accounts = [];
  defaultOrg = {};
  pageSize = 50;
  calls.length = 0;
  links.length = 0;
  deletes.length = 0;
  sessions.clear();
});

afterEach(() => {
  composio.holdPersonalKeyWhile(() => false);
});

let made = 0;
const connect = (you: ForYou, slug: string, status = "ACTIVE"): FakeAccount => {
  const account = { id: `ca_${++made}`, project: you.projectId, user_id: you.userId, status, toolkit: { slug }, updated_at: `2026-11-${String(10 + (made % 18)).padStart(2, "0")}T00:00:00Z` };
  accounts.push(account);
  return account;
};

async function saveKey(key: string, options: { current?: AppConfig["composio"]; shared?: boolean; orgId?: string } = {}) {
  const replies: Array<{ status: number; body: Record<string, unknown> }> = [];
  const cfg: AppConfig = { composio: options.current };
  const busy = () => ({ get: () => false, set: () => undefined });
  const deps = {
    store: { bots: [], patchBot: () => null, clearVoiceSelections: () => undefined },
    cfg,
    registry: { get: () => undefined, forgetSnapshots: () => undefined },
    sessions: { revalidateEmailSessions: () => undefined },
    browserCleanup: { hasPendingProfile: () => false, prepare: () => { throw new Error("no profile is removed here"); }, abort: () => undefined, commit: () => { throw new Error("no profile is removed here"); }, ensure: async () => true },
    browserLive: { closeAll: () => undefined, closeForSession: () => undefined },
    browserRuntime: { heldBy: () => undefined },
    usedBrowserSessions: new Map(),
    closeBrowser: async () => true,
    browserEngineSwitched: () => undefined,
    decider: { testKey: async () => ({ ok: true }) },
    sharedComputers: { close: () => undefined },
    sharedComputerControl: { close: () => undefined },
    hostedModels: false,
    cloudHome: false,
    composioProjectShared: () => options.shared === true,
    lendingEnabled: () => true,
    providerConfigs: () => ({}),
    localVmIdleMs: () => 480 * 60_000,
    localVmIdles: new Map(),
    vpsIdleMs: () => 480 * 60_000,
    vpsIdles: new Map(),
    vpsServerSwitched: () => undefined,
    localVmActiveThreads: new Set(),
    localVmLifecycleBusy: new Set(),
    localVmImageBusy: busy(),
    localVmModeChangeBusy: busy(),
    localVmModeChanging: () => () => undefined,
    providerConfigBusy: busy(),
    computerProviderConfigTransitions: new Set(),
    managedBoatOwners: () => [],
    providerOperationConflict: () => null,
    perBotLocalVmCountForModeChange: async () => 0,
    checkedModelSelection: () => ({ ok: false, status: 400, error: "no engines here" }),
    policyModelRefusal: () => undefined,
    browserSessionSpec: () => ({ command: "", env: {} }),
    configStatus: () => ({}),
    configForAccess: (status: unknown) => status,
    resyncOpenCodeProviderKeys: () => undefined,
    revokeEngineCapabilities: () => undefined,
    reloadProviders: async () => undefined,
    broadcast: () => undefined,
    drainQueuedSends: () => undefined,
  } as unknown as ConfigRouteDeps;
  await createConfigRoutes(deps)({
    req: {}, res: {}, url: new URL("http://host/api/config"), path: "/api/config", method: "PUT", auth: {},
    json: (_res: unknown, status: number, body: Record<string, unknown>) => { replies.push({ status, body }); },
    readBody: async () => ({ composio: { apiKey: key, ...(options.orgId ? { personal: { orgId: options.orgId } } : {}) } }),
  } as unknown as Parameters<ReturnType<typeof createConfigRoutes>>[0]).catch((error: unknown) => { replies.push({ status: 599, body: { error: String(error) } }); });
  return { replies, cfg };
}

const ORGANIZATIONS = "/api/connectors/composio-users/organizations";

function routes(cfg: AppConfig, shared = false) {
  const handler = createComposioUserRoutes({
    cfg: () => cfg, shared: () => shared, mode: composio.connectionMode, state: usersState, switchUser, rediscover: rediscoverUser,
    organizations: personalOrganizations, chooseOrganization: choosePersonalOrganization, switched: () => undefined,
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
  return { call };
}

const saved = (): NonNullable<AppConfig["composio"]> => (JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8")) as AppConfig).composio ?? {};
const keyHeaders = () => calls.flatMap((call) => [call.headers["x-api-key"], call.headers["x-user-api-key"]]).filter(Boolean);
const connectedSlugs = async (cfg: AppConfig) =>
  Object.entries((await composio.connectedServicesInventory(cfg)).services).filter(([, state]) => state.connected).map(([slug]) => slug).sort();

async function savedPerson(key: string): Promise<AppConfig> {
  const { replies } = await saveKey(key);
  expect(replies.filter((reply) => reply.status >= 400)).toEqual([]);
  return { composio: saved() };
}

describe("saving a personal key", () => {
  it("finds the person's Composio For You organization, project and user, and saves them with a Session for that user", async () => {
    const [alice] = people[ALICE]!;
    const { replies } = await saveKey(ALICE);
    expect(replies.filter((reply) => reply.status >= 400)).toEqual([]);
    expect(saved()).toMatchObject({ apiKey: ALICE, userId: "cu_alice", sessionId: expect.stringMatching(/^trs_/u), personal: { orgId: "org_acme", orgName: "Acme", projectId: "pr_acme_you" } });
    expect(calls.slice(0, 3).map((call) => `${call.method} ${call.path}`)).toEqual(["GET /auth/session/info", "GET /org/list", "POST /org/consumer/project/resolve"]);
    expect(calls[2]!.headers["x-org-id"]).toBe("org_acme");
    const created = calls.find((call) => call.method === "POST" && call.path === "/tool_router/session")!;
    expect([created.headers["x-user-api-key"], created.headers["x-org-id"], created.headers["x-project-id"], created.headers["x-api-key"]]).toEqual([ALICE, alice!.orgId, alice!.projectId, undefined]);
    expect([...sessions.values()].map((session) => session.body.user_id)).toEqual(["cu_alice"]);
  });

  it("says when Composio no longer accepts the key, and saves nothing", async () => {
    const { replies } = await saveKey(EXPIRED);
    expect(replies).toEqual([{ status: 400, body: { error: expect.stringMatching(/expired or been revoked/u), code: "composio_personal_key_rejected" } }]);
    expect(sessions.size).toBe(0);
  });

  it("says when the key's account belongs to no organization", async () => {
    const { replies } = await saveKey(NO_ORG);
    expect(replies).toEqual([{ status: 400, body: { error: expect.stringMatching(/no organization/u), code: "composio_no_organization" } }]);
    expect(sessions.size).toBe(0);
  });

  it("uses the organization the key's own session is in, when it has several", async () => {
    defaultOrg[TWO_ORGS] = "org_work";
    const { replies } = await saveKey(TWO_ORGS);
    expect(replies.filter((reply) => reply.status >= 400)).toEqual([]);
    expect(saved()).toMatchObject({ userId: "cu_two_work", personal: { orgId: "org_work", orgName: "Work", projectId: "pr_work_you" } });
  });

  it("keeps the key unused while it has several organizations and none of its own, reading every page, until one is chosen", async () => {
    const { replies } = await saveKey(TWO_ORGS);
    expect(replies.filter((reply) => reply.status >= 400)).toEqual([]);
    expect(calls.filter((call) => call.path === "/org/list").map((call) => call.query.get("cursor"))).toEqual([null, "1"]);
    expect(sessions.size).toBe(0);
    const cfg: AppConfig = { composio: saved() };
    expect(cfg.composio).toMatchObject({ apiKey: TWO_ORGS, userId: "", personal: {} });
    expect(projectApiKey(cfg)).toBeNull();
    expect(composio.personalKeyStatus(cfg)).toEqual({ personal: { orgName: "", choose: true } });

    const { call } = routes(cfg);
    expect(await call("GET", undefined, ORGANIZATIONS)).toEqual({ status: 200, body: { organizations: [{ id: "org_home", name: "Home" }, { id: "org_work", name: "Work" }], current: null } });
    expect((await call("POST", { orgId: "org_home" }, ORGANIZATIONS)).status).toBe(200);
    expect(saved()).toMatchObject({ apiKey: TWO_ORGS, userId: "cu_two_home", personal: { orgId: "org_home", orgName: "Home", projectId: "pr_home_you" } });
    expect(projectApiKey(cfg)).toBe(TWO_ORGS);
    expect((await usersState(cfg)).personal).toEqual({ orgName: "Home" });

    expect((await call("POST", { orgId: "org_work" }, ORGANIZATIONS)).status).toBe(200);
    expect(cfg.composio).toMatchObject({ userId: "cu_two_work", personal: { orgId: "org_work" } });
    expect([...sessions.values()].map((session) => session.body.user_id)).toEqual(["cu_two_home", "cu_two_work"]);
  });

  it("counts as a connection change, as choosing another organization does, so a routine's next check looks at the apps it brought", async () => {
    const before = composio.connectionChanges();
    const cfg = await savedPerson(ALICE);
    const saving = composio.connectionChanges();
    expect(saving).toBeGreaterThan(before);
    expect((await routes(cfg).call("POST", { orgId: "org_acme" }, ORGANIZATIONS)).status).toBe(200);
    expect(composio.connectionChanges()).toBeGreaterThan(saving);
  });

  it("uses the organization named with the key", async () => {
    const { replies } = await saveKey(TWO_ORGS, { orgId: "org_work" });
    expect(replies.filter((reply) => reply.status >= 400)).toEqual([]);
    expect(saved()).toMatchObject({ userId: "cu_two_work", personal: { orgId: "org_work" } });
  });

  it("refuses an organization the key does not belong to", async () => {
    await expect(resolvePersonalKey(ALICE, "org_work")).rejects.toMatchObject({ status: 400, code: "composio_unknown_organization" });
  });

  it("says which key is needed and where it comes from when the dashboard's consumer MCP key or another key is pasted", async () => {
    for (const [key, start] of [["ck_dashboard_consumer", /consumer MCP key \(ck_\)/u], ["sk-something-else", /start with ak_ \(a project key\) or uak_/u]] as const) {
      const { replies } = await saveKey(key);
      expect(replies).toEqual([{ status: 400, body: { error: expect.stringMatching(start), code: "composio_key_kind" } }]);
      expect(replies[0]!.body.error).toMatch(/Sign in with Composio.*personal key \(uak_\).*project key \(ak_\)/u);
    }
    expect(calls).toEqual([]);
  });

  it("is refused on a server several people share, before any call to Composio", async () => {
    const { replies } = await saveKey(ALICE, { shared: true });
    expect(replies).toEqual([{ status: 403, body: { error: expect.stringMatching(/several people share/u), code: "composio_personal_key_shared" } }]);
    expect(calls).toEqual([]);
  });
});

describe("the same connections as composio.dev", () => {
  it("shows every app of the person's For You user, across pages, and only theirs", async () => {
    const [alice] = people[ALICE]!, [bob] = people[BOB]!;
    pageSize = 2;
    for (const slug of ["gmail", "github", "slack", "notion", "linear"]) connect(alice!, slug);
    connect(alice!, "googlecalendar", "EXPIRED");
    connect(bob!, "hubspot");
    const cfg = await savedPerson(ALICE);
    expect(await connectedSlugs(cfg)).toEqual(["github", "gmail", "linear", "notion", "slack"]);
    const listings = calls.filter((call) => call.path === "/connected_accounts");
    expect(new Set(listings.map((call) => call.query.get("user_ids")))).toEqual(new Set(["cu_alice"]));
    expect(listings.map((call) => call.query.get("cursor")).filter(Boolean).length).toBeGreaterThanOrEqual(2);
    expect(keyHeaders().every((value) => value === ALICE)).toBe(true);
  });

  it("connects an app here as the person's For You user, and it then shows on both sides", async () => {
    const [alice] = people[ALICE]!;
    const cfg = await savedPerson(ALICE);
    const { url } = await composio.authorizeService(cfg, "github");
    expect(url).toBe("https://connect.composio.dev/link/github");
    expect(links).toEqual([{ session: cfg.composio!.sessionId, toolkit: "github" }]);
    connect(alice!, "github");
    expect(accounts.filter((account) => account.user_id === "cu_alice").map((account) => account.toolkit.slug)).toEqual(["github"]);
    expect(await connectedSlugs(cfg)).toEqual(["github"]);
  });

  it("removes an app here from Composio too, and one removed on composio.dev goes from here", async () => {
    const [alice] = people[ALICE]!;
    const gmail = connect(alice!, "gmail");
    const slack = connect(alice!, "slack");
    const cfg = await savedPerson(ALICE);
    expect(await composio.removeService(cfg, "gmail")).toEqual({ removed: 1 });
    expect(deletes).toEqual([gmail.id]);
    expect(await connectedSlugs(cfg)).toEqual(["slack"]);

    accounts = accounts.filter((account) => account.id !== slack.id);
    expect(await connectedSlugs(cfg)).toEqual([]);
  });

  it("lists the person's own apps for Settings and the Apps page, and offers no other Composio user", async () => {
    const [alice] = people[ALICE]!;
    connect(alice!, "gmail");
    connect(alice!, "gmail");
    connect(alice!, "notion");
    const cfg = await savedPerson(ALICE);
    for (const state of [await usersState(cfg), await rediscoverUser(cfg)]) {
      expect(state).toMatchObject({ current: { userId: "cu_alice", apps: ["gmail", "notion"], accounts: 3 }, others: [], choose: false, personal: { orgName: "Acme" } });
    }
    await expect(switchUser(cfg, "default")).rejects.toMatchObject({ status: 409 });
    expect(calls.some((call) => call.query.get("account_type") === "ALL")).toBe(false);
  });

  it("relays a bot's tool calls to the Session with the personal key's headers, kept in this server", async () => {
    const cfg = await savedPerson(ALICE);
    calls.length = 0;
    const reply = await composio.relayMcp(cfg, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(reply.status).toBe(200);
    const relayed = calls.find((call) => call.path.startsWith("/mcp/"))!;
    expect([relayed.headers["x-user-api-key"], relayed.headers["x-org-id"], relayed.headers["x-project-id"], relayed.headers["x-api-key"]]).toEqual([ALICE, "org_acme", "pr_acme_you", undefined]);
  });
});

describe("each person's own", () => {
  it("never shows one person's connections to another in the same organization", async () => {
    const [alice] = people[ALICE]!, [bob] = people[BOB]!;
    connect(alice!, "gmail");
    connect(bob!, "slack");
    const aliceCfg = await savedPerson(ALICE);
    const bobCfg = await savedPerson(BOB);
    expect(await connectedSlugs(aliceCfg)).toEqual(["gmail"]);
    expect(await connectedSlugs(bobCfg)).toEqual(["slack"]);
    expect((await usersState(bobCfg)).current.apps).toEqual(["slack"]);
  });

  it("holds a saved personal key once the server is one several people share: nothing reaches Composio with it", async () => {
    const [alice] = people[ALICE]!;
    connect(alice!, "gmail");
    const cfg = await savedPerson(ALICE);
    composio.holdPersonalKeyWhile(() => true);
    calls.length = 0;
    expect(projectApiKey(cfg)).toBeNull();
    expect(composio.connectionMode(cfg)).not.toBe("self-hosted");
    expect(composio.personalKeyStatus(cfg)).toEqual({ personal: { orgName: "Acme", held: true } });
    await composio.connectedServicesInventory(cfg).catch(() => undefined);
    await composio.relayMcp(cfg, { jsonrpc: "2.0", id: 1, method: "tools/list" }).catch(() => undefined);
    expect(keyHeaders()).toEqual([]);
    const { replies } = await saveKey(ALICE);
    expect(replies[0]).toMatchObject({ status: 403, body: { code: "composio_personal_key_shared" } });
  });

  it("answers the Settings and Apps routes with a 403 on a shared server, before any call to Composio", async () => {
    const cfg = await savedPerson(ALICE);
    calls.length = 0;
    const { call } = routes(cfg, true);
    for (const reply of [await call("GET"), await call("GET", undefined, ORGANIZATIONS), await call("POST", { orgId: "org_acme" }, ORGANIZATIONS)]) expect(reply.status).toBe(403);
    expect(calls).toEqual([]);
  });
});

describe("the project key beside it", () => {
  it("replaces a personal key without carrying its For You user into the Platform project", async () => {
    await savedPerson(ALICE);
    const { replies } = await saveKey(PROJECT_KEY, { current: saved() });
    expect(replies.filter((reply) => reply.status >= 400)).toEqual([]);
    const now = saved();
    expect(now.apiKey).toBe(PROJECT_KEY);
    expect(now.userId).toMatch(/^openmausbot_/u);
    expect(now.personal).toEqual({});
    expect(composio.personalKeyStatus({ composio: now })).toEqual({});
  });

  it("keeps a personal key's organization when an older version saves its Session", () => {
    saveConfig({ composio: { apiKey: ALICE, userId: "cu_alice", sessionId: "trs_1", personal: { orgId: "org_acme", orgName: "Acme", projectId: "pr_acme_you" } } });
    saveConfig({ composio: { userId: "cu_alice", sessionId: "trs_2" } });
    expect(saved()).toEqual({ apiKey: ALICE, userId: "cu_alice", sessionId: "trs_2", personal: { orgId: "org_acme", orgName: "Acme", projectId: "pr_acme_you" } });
  });
});
