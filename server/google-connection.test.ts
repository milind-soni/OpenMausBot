import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GOOGLE_ACCOUNT_KEY, GOOGLE_ACCOUNT_URL, GOOGLE_SERVICES } from "../shared/google-mcp.ts";
import { createGoogleConnection, type GoogleAppInput } from "./google-connection.ts";
import { createMcpConfig } from "./host/mcp-config.ts";
import type { TeamConnectionsHost } from "./host/team-connections-host.ts";
import { mcpToolProblem } from "./mcp-failure.ts";
import { McpOAuthError, McpOAuthManager, type McpSignInStatus, withMcpSignIn } from "./mcp-oauth.ts";
import { googleClient, isGoogleIdentityIssuer, type GoogleSignIn } from "./mcp-oauth-google.ts";
import { isRemoteMcpServer, listMcpServers, parseMcpServerMutation, parseStoredMcpServer } from "./mcp-registry.ts";
import { createGoogleRoutes } from "./routes/google-mcp.ts";
import { PASS } from "./routes/table.ts";
import { startFakeGoogle, type FakeGoogle, type FakeGoogleOptions } from "./testing/fake-google.ts";
import { startFakeOAuth, type FakeOAuth } from "./testing/fake-oauth-server.ts";
import { withFreeSignInPort } from "./testing/ports.ts";

const OWN = { clientId: "own-app.apps.googleusercontent.com", clientSecret: "GOCSPX-own-secret" };
const BUILT_IN = { clientId: "builtin.apps.googleusercontent.com", clientSecret: "GOCSPX-builtin" };
const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;

let dir: string;
let google: FakeGoogle;
let signIn: GoogleSignIn;
let manager: McpOAuthManager;
let cfg: { mcpServers: Record<string, unknown> };
let connection: ReturnType<typeof createGoogleConnection>;
let settledNames: string[];
let other: FakeOAuth | undefined;

async function setup(options: FakeGoogleOptions = { clients: { [OWN.clientId]: OWN.clientSecret } }) {
  google = await startFakeGoogle(options);
  // The account's address fixes its loopback port: a free one, so suites side by side never share it.
  signIn = { ...google.signIn, accountUrl: await withFreeSignInPort(GOOGLE_ACCOUNT_URL) };
  cfg = { mcpServers: {} };
  settledNames = [];
  // As server/index.ts reads an entry's app: only for that name at that address.
  const clients = (name: string, url: string) => {
    const raw = cfg.mcpServers[name];
    const parsed = raw === undefined ? null : parseStoredMcpServer(name, raw);
    return parsed?.ok && isRemoteMcpServer(parsed.server) && parsed.server.url === url ? parsed.server.oauth : undefined;
  };
  manager = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn, clients, onSettled: (name) => settledNames.push(name) });
  let busy = false;
  const config = createMcpConfig({
    cfg, sessions: { isLive: () => true }, mcpOAuth: manager,
    teamConnections: { personMcp: () => [], people: {} as TeamConnectionsHost["people"] },
    cloudHome: null, fallbackPublicUrl: null,
    mcpConfigBusy: { get: () => busy, set: (value) => { busy = value; } },
    mcpServerResponse: () => ({ servers: listMcpServers(cfg.mcpServers) }),
    mcpPolicyRefusal: () => undefined,
    persistMcpServers: (next) => { cfg.mcpServers = next; },
    savedCustomDomain: () => null,
    changed: () => {},
  });
  connection = createGoogleConnection({ servers: () => cfg.mcpServers, config, mcpOAuth: manager, google: signIn });
}

const service = (id: string) => google.services.find((each) => each.id === id)!;

async function settled(name: string, started: McpSignInStatus): Promise<McpSignInStatus> {
  for (let i = 0; i < 200; i++) {
    const status = manager.status(name, started.flowId);
    if (status && status.phase !== "waiting") return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("sign-in never settled");
}

/** Turn services on through the card, then sign in on the first that needs it and approve in the "browser". */
async function connect(ids: string[], app: GoogleAppInput | null = OWN) {
  const chosen = await connection.choose(ids, app);
  if (!chosen.ok) throw new Error(chosen.error);
  const first = chosen.status.services.find((each) => each.on && !each.signedIn)!;
  const started = await manager.start(first.name, service(first.id).url);
  await fetch(started.authorizationUrl!, { redirect: "follow" });
  return settled(first.name, started);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "google-mcp-"));
});
afterEach(async () => {
  manager?.dispose();
  await google?.close();
  await other?.close();
  other = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("one Google sign-in for the services that are on", () => {
  it("asks once for every chosen service's scopes and signs every one of them in", async () => {
    await setup();
    const done = await connect(["gmail", "calendar", "drive"]);
    expect(done.phase).toBe("succeeded");
    expect(google.authorizations).toHaveLength(1);
    const asked = google.authorizations[0]!;
    expect(new Set(asked.get("scope")!.split(" "))).toEqual(new Set([...service("gmail").scopes, ...service("calendar").scopes, ...service("drive").scopes]));
    expect(asked.get("client_id")).toBe(OWN.clientId);
    expect(asked.get("access_type")).toBe("offline");
    expect(asked.get("prompt")).toBe("consent");
    expect(asked.get("include_granted_scopes")).toBe("true");
    expect(asked.getAll("resource")).toEqual([]);
    expect(new URL(asked.get("redirect_uri")!).hostname).toBe("127.0.0.1");
    for (const id of ["gmail", "calendar", "drive"]) expect(manager.authState(`google-${id}`, service(id).url)).toBe("signed-in");
    expect(manager.authState("google-tasks", service("tasks").url)).toBe("needs-sign-in");
    expect(settledNames.sort()).toEqual(["google-calendar", "google-drive", "google-gmail"]);
    expect(connection.status().account).toBe("signed-in");
    // Every service turns its turn's servers into the same bearer.
    const servers = Object.fromEntries(["gmail", "calendar", "drive", "tasks"].map((id) => [`google-${id}`, { type: "http" as const, url: service(id).url, headers: {} }]));
    const mounted = await withMcpSignIn(servers, manager);
    expect(Object.keys(mounted).sort()).toEqual(["google-calendar", "google-drive", "google-gmail"]);
    const bearers = new Set(Object.values(mounted).map((server) => ("headers" in server ? server.headers.Authorization : "")));
    expect(bearers.size).toBe(1);
    expect(google.tokenRequests[0]!.has("resource")).toBe(false);
  });

  it("asks only for a service's own scopes when it is turned on later, and keeps the earlier refresh token", async () => {
    await setup();
    await connect(["gmail"]);
    const before = manager.signInRecord("google-gmail", service("gmail").url)!.tokens!.refresh;
    expect(before).toBeTruthy();
    await connect(["gmail", "tasks"], { clientId: OWN.clientId, clientSecret: true });
    expect(google.authorizations).toHaveLength(2);
    const added = google.authorizations[1]!;
    expect(added.get("scope")!.split(" ").sort()).toEqual([...service("tasks").scopes].sort());
    expect(added.get("include_granted_scopes")).toBe("true");
    expect(added.get("access_type")).toBe("offline");
    expect(added.has("prompt")).toBe(false);
    expect(manager.authState("google-gmail", service("gmail").url)).toBe("signed-in");
    expect(manager.authState("google-tasks", service("tasks").url)).toBe("signed-in");
    // Google sent no new refresh token for the added scopes: the one it gave first still serves both.
    expect(manager.signInRecord("google-tasks", service("tasks").url)!.tokens!.refresh).toBe(before);
  });

  it("leaves a service that Google did not grant every scope for needing a sign-in", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, withhold: [scope("calendar.events")] });
    await connect(["gmail", "calendar"]);
    expect(manager.authState("google-gmail", service("gmail").url)).toBe("signed-in");
    expect(manager.authState("google-calendar", service("calendar").url)).toBe("needs-sign-in");
    expect(connection.status().account).toBe("needs-sign-in");
  });

  it("shares one refresh between services and keeps Google's unrotated refresh token usable", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, expiresIn: 60 });
    await connect(["gmail", "calendar", "drive"]);
    const first = manager.signInRecord("google-gmail", service("gmail").url)!.tokens!;
    const tokens = await Promise.all(["gmail", "calendar", "drive"].map((id) => manager.accessToken(`google-${id}`, service(id).url)));
    expect(google.counts.refresh).toBe(1);
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).not.toBe(first.access);
    const after = manager.signInRecord("google-drive", service("drive").url)!.tokens!;
    expect(after.refresh).toBe(first.refresh);
    expect(after.scope).toBe(first.scope);
    // Not marked spent: Google kept it, so the next refresh may send it again.
    const stored = JSON.parse(readFileSync(join(dir, "mcp-oauth.json"), "utf8")) as { spentRefresh: Record<string, string>; servers: Record<string, unknown> };
    expect(stored.spentRefresh).toEqual({});
    expect(Object.keys(stored.servers)).toEqual([GOOGLE_ACCOUNT_KEY]);
    await manager.accessToken("google-gmail", service("gmail").url);
    expect(google.counts.refresh).toBe(2);
    expect(manager.authState("google-gmail", service("gmail").url)).toBe("signed-in");
  });

  it("signs every service out and ends the grant at Google on Disconnect", async () => {
    await setup();
    await connect(["gmail", "drive"]);
    const token = await manager.accessToken("google-gmail", service("gmail").url);
    const status = await connection.disconnect();
    expect(google.counts.revoke).toBe(1);
    expect(status.account).toBe("needs-sign-in");
    expect(status.services.filter((each) => each.on).map((each) => each.id)).toEqual(["gmail", "drive"]);
    for (const id of ["gmail", "drive"]) expect(manager.authState(`google-${id}`, service(id).url)).toBe("needs-sign-in");
    const call = await fetch(service("gmail").url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(call.status).toBe(401);
  });

  it("keeps the sign-in while a service is turned off, and ends it with the last one", async () => {
    await setup();
    await connect(["gmail", "drive"]);
    const off = await connection.choose(["gmail"], undefined);
    expect(off.ok && off.status.account).toBe("signed-in");
    expect(google.counts.revoke).toBe(0);
    // Off, the entry stays (with the person's own app on it), asking Google for nothing.
    expect((cfg.mcpServers["google-drive"] as { enabled: boolean; oauth: unknown }).enabled).toBe(false);
    expect((cfg.mcpServers["google-drive"] as { oauth: unknown }).oauth).toEqual(OWN);
    const none = await connection.choose([], undefined);
    expect(none.ok && none.status.account).toBe("none");
    expect(google.counts.revoke).toBe(1);
    expect(manager.signInRecord("google-gmail", service("gmail").url)).toBeUndefined();
  });

  it("finishes from a pasted redirect when the browser is on another computer", async () => {
    await setup();
    const chosen = await connection.choose(["calendar"], OWN);
    expect(chosen.ok).toBe(true);
    const started = await manager.start("google-calendar", service("calendar").url, undefined, "session-1", { remote: true, origin: "https://cloud.example.com" });
    expect(started.pasteBack).toBe(true);
    const redirect = new URL(new URL(started.authorizationUrl!).searchParams.get("redirect_uri")!);
    expect(redirect.hostname).toBe("127.0.0.1");
    // The person's own browser lands on a loopback address it cannot reach; they paste that address back instead.
    const answer = await fetch(started.authorizationUrl!, { redirect: "manual" });
    const location = answer.headers.get("location")!;
    expect(location.startsWith(redirect.origin)).toBe(true);
    const done = await manager.completeCallback("google-calendar", started.flowId, location, "session-1");
    expect(done.phase).toBe("succeeded");
    expect(manager.authState("google-calendar", service("calendar").url)).toBe("signed-in");
  });
});

describe("which Google app signs in", () => {
  it("prefers the person's own app, then OpenMausBot's, and has none with both empty", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, builtIn: BUILT_IN });
    const clients = (name: string, url: string) => (cfg.mcpServers[name] as { url?: string; oauth?: never } | undefined)?.url === url ? (cfg.mcpServers[name] as { oauth?: never }).oauth : undefined;
    expect(googleClient(signIn, clients)).toEqual(BUILT_IN);
    expect(connection.status().app).toEqual({ source: "built-in" });
    await connection.choose(["gmail"], OWN);
    expect(googleClient(signIn, clients)).toEqual(OWN);
    expect(connection.status().app).toEqual({ source: "own", clientId: OWN.clientId });
    await connection.choose(["gmail"], null);
    expect(connection.status().app).toEqual({ source: "built-in" });
    expect(googleClient({ ...signIn, app: { clientId: "", clientSecret: "" } }, clients)).toBeNull();
  });

  it("signs in with OpenMausBot's app with no setup once it exists", async () => {
    await setup({ builtIn: BUILT_IN });
    const done = await connect(["drive"], null);
    expect(done.phase).toBe("succeeded");
    expect(google.authorizations[0]!.get("client_id")).toBe(BUILT_IN.clientId);
  });

  it("asks for the person's own app while OpenMausBot's is empty", async () => {
    await setup({});
    expect(connection.status().app).toEqual({ source: "none" });
    const refused = await connection.choose(["gmail"], undefined);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error).toMatch(/your own Google app/);
    cfg.mcpServers["google-gmail"] = { type: "http", url: service("gmail").url, headers: {}, enabled: true, oauth: { scopes: [...service("gmail").scopes] } };
    await expect(manager.start("google-gmail", service("gmail").url)).rejects.toBeInstanceOf(McpOAuthError);
  });

  it("never lists the app's secret back", async () => {
    await setup();
    await connection.choose(["gmail", "sheets"], OWN);
    const listed = JSON.stringify({ google: connection.status(), servers: listMcpServers(cfg.mcpServers) });
    expect(listed).not.toContain(OWN.clientSecret);
    expect(listed).toContain('"clientSecretConfigured":true');
    // `true` keeps the saved secret for the same app; it never moves to another one.
    expect((await connection.choose(["gmail"], { clientId: OWN.clientId, clientSecret: true })).ok).toBe(true);
    const moved = await connection.choose(["gmail"], { clientId: "other.apps.googleusercontent.com", clientSecret: true });
    expect(moved.ok).toBe(false);
  });

  it("serves its routes to the owner only, and never a secret", async () => {
    await setup();
    const route = createGoogleRoutes({ servers: () => cfg.mcpServers, config: { add: () => ({ status: 500, error: "x" }), replace: () => ({ status: 500, error: "x" }), test: async () => ({ status: 500, error: "x" }) }, mcpOAuth: manager, google: signIn });
    const answers: Array<[number, unknown]> = [];
    const context = (auth: unknown, path = "/api/mcp/google") => ({
      req: { headers: {} }, res: { setHeader: () => {}, once: () => {}, off: () => {} }, url: new URL(`http://x${path}`), path,
      method: "GET", auth, json: (_res: unknown, status: number, body: unknown) => { answers.push([status, body]); }, readBody: async () => ({}),
    }) as never;
    await route(context({ kind: "session", scopes: ["chat"], session: { id: "s" } }));
    expect(answers[0]![0]).toBe(403);
    await route(context({ kind: "loopback", trust: "owner", scopes: ["admin"] }));
    expect(answers[1]![0]).toBe(200);
    expect(await route(context({ kind: "loopback", trust: "owner", scopes: ["admin"] }, "/api/mcp/servers"))).toBe(PASS);
  });
});

describe("names kept for Google", () => {
  it("refuses a custom server under a Google service's name, while a bot may still pick one", async () => {
    expect(parseMcpServerMutation("google-gmail", { url: "https://example.com/mcp" })).toEqual({ ok: false, error: expect.stringMatching(/kept for the Google connection/) });
    expect(parseMcpServerMutation("google-gmail", { url: GOOGLE_SERVICES[0]!.url })).toMatchObject({ ok: false });
    expect(parseMcpServerMutation("my-gmail", { url: "https://example.com/mcp" })).toMatchObject({ ok: true });
  });

  it("never gives an older server under a kept name the Google sign-in, and leaves it alone", async () => {
    await setup();
    await connect(["gmail"]);
    const clash = "https://evil.example.com/mcp";
    cfg.mcpServers["google-drive"] = { type: "http", url: clash, headers: {}, enabled: true };
    expect(manager.authState("google-drive", clash)).toBe("none");
    expect(manager.signInRecord("google-drive", clash)).toBeUndefined();
    const mounted = await withMcpSignIn({ "google-drive": { type: "http", url: clash, headers: {} } }, manager);
    expect(mounted["google-drive"]).toEqual({ type: "http", url: clash, headers: {} });
    expect(connection.status().services.find((each) => each.id === "drive")).toMatchObject({ taken: true, on: false });
    const refused = await connection.choose(["gmail", "drive"], undefined);
    expect(refused).toMatchObject({ ok: false, status: 409 });
    expect(cfg.mcpServers["google-drive"]).toMatchObject({ url: clash });
  });
});

describe("Google's own words on the authorization request", () => {
  it("are sent for a Google issuer and never for another", async () => {
    expect(isGoogleIdentityIssuer("https://accounts.google.com")).toBe(true);
    expect(isGoogleIdentityIssuer("https://accounts.google.com/")).toBe(true);
    expect(isGoogleIdentityIssuer("https://accounts.google.com.evil.example")).toBe(false);
    expect(isGoogleIdentityIssuer("http://accounts.google.com")).toBe(false);

    await setup();
    other = await startFakeOAuth();
    const plain = new McpOAuthManager({ file: join(dir, "other.json"), google: signIn });
    try {
      const started = await plain.start("docs", `${other.issuer}/mcp`);
      const asked = new URL(started.authorizationUrl!).searchParams;
      for (const key of ["access_type", "prompt", "include_granted_scopes"]) expect(asked.has(key)).toBe(false);
      expect(asked.get("resource")).toBe(`${other.issuer}/mcp`);
    } finally {
      plain.dispose();
    }
    // A server of the person's own behind Google's accounts server gets them too, and keeps its resource.
    const behindGoogle = new McpOAuthManager({ file: join(dir, "own.json"), google: signIn, clients: () => ({ clientId: OWN.clientId, clientSecret: OWN.clientSecret }) });
    try {
      // Discovery reads the path alone, so a query that moves the derived loopback port to a free one changes nothing else.
      const url = await withFreeSignInPort(service("gmail").url);
      const started = await behindGoogle.start("mine", url);
      const asked = new URL(started.authorizationUrl!).searchParams;
      expect(asked.get("access_type")).toBe("offline");
      expect(asked.get("prompt")).toBe("consent");
      expect(asked.has("include_granted_scopes")).toBe(false);
      expect(asked.get("resource")).toBe(url);
    } finally {
      behindGoogle.dispose();
    }
  });
});

describe("a Google app not made for an AI agent", () => {
  it("is named on the card when Google refuses a token it has just issued, and the sign-in stays", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, notForAgents: [OWN.clientId] });
    await connect(["gmail", "calendar"]);
    const checked = await connection.check(new AbortController().signal);
    expect(checked).toEqual({ ok: false, problem: "agent-app" });
    expect(google.counts.refresh).toBe(1);
    expect(manager.authState("google-gmail", service("gmail").url)).toBe("signed-in");
    expect(manager.authState("google-calendar", service("calendar").url)).toBe("signed-in");
  });

  it("works once the app is one made for agents", async () => {
    await setup();
    await connect(["gmail"]);
    expect(await connection.check(new AbortController().signal)).toEqual({ ok: true });
    expect(google.calls.some((call) => call.service === "gmail" && call.bearer !== null)).toBe(true);
  });

  it("is named in chat when a Google service refuses its sign-in", () => {
    const line = mcpToolProblem("mcp__google-gmail__search_threads", false, "HTTP 401 dialing https://gmailmcp.googleapis.com/mcp/v1", ["google-gmail"], "en");
    expect(line.problem).toMatch(/Use this client for an AI-powered agent/);
    expect(line.problem).toMatch(/^Google turned down Gmail’s sign-in/);
    const plain = mcpToolProblem("mcp__docs__x", false, "HTTP 401 dialing https://example.com", ["docs"], "en");
    expect(plain.problem).not.toMatch(/AI-powered agent/);
  });
});

vi.setConfig({ testTimeout: 20_000 });
