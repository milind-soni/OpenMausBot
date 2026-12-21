import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GOOGLE_ACCOUNT_KEY, GOOGLE_ACCOUNT_URL, GOOGLE_NOT_ON_TEAM, GOOGLE_SERVICES, googleReadScopes } from "../shared/google-mcp.ts";
import { releaseConnection, signInDigest } from "./cloud-connections.ts";
import { createGoogleConnection, type GoogleAppInput } from "./google-connection.ts";
import { createMcpConfig } from "./host/mcp-config.ts";
import { createTeamConnectionsHost, type TeamConnectionsHost } from "./host/team-connections-host.ts";
import { mcpToolProblem } from "./mcp-failure.ts";
import { McpOAuthError, McpOAuthManager, type McpSignInStatus, withMcpSignIn } from "./mcp-oauth.ts";
import { GOOGLE_SIGN_IN, googleClient, googleRequest, googleServiceGranted, isGoogleIdentityIssuer, type GoogleSignIn } from "./mcp-oauth-google.ts";
import { isRemoteMcpServer, listMcpServers, parseMcpServerMutation, parseStoredMcpServer } from "./mcp-registry.ts";
import { createGoogleRoutes } from "./routes/google-mcp.ts";
import { PASS } from "./routes/table.ts";
import { startFakeGoogle, type FakeGoogle, type FakeGoogleOptions } from "./testing/fake-google.ts";
import { FAKE_CLOUD, RELAY_SERVICES } from "./testing/fake-google-relay.ts";
import type { BuiltInGoogleApp } from "./google-sign-in-relay.ts";
import { startFakeOAuth, type FakeOAuth } from "./testing/fake-oauth-server.ts";
import { withFreeSignInPort } from "./testing/ports.ts";

const OWN = { clientId: "own-app.apps.googleusercontent.com", clientSecret: "GOCSPX-own-secret" };
const BUILT_IN = { clientId: "builtin.apps.googleusercontent.com", clientSecret: "GOCSPX-builtin" };
const READ_ONLY_REAUTH = "Google did not confirm read-only access. Remove this app’s access in your Google Account, then reconnect.";
const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;
/** MausBot's own app as a relay describes it, for checks that need no relay running. */
const RELAY_APP: BuiltInGoogleApp = {
  clientId: BUILT_IN.clientId, issuer: "https://accounts.google.com", start: "https://cloud.example/api/google-sign-in/start",
  tokenEndpoint: "https://cloud.example/api/google-sign-in/token", revocationEndpoint: "https://oauth2.googleapis.com/revoke",
  identityScopes: ["openid", "email"], services: RELAY_SERVICES, returnTo: `${FAKE_CLOUD.origin}/mcp-oauth/callback`,
};
/** A relay source that always says `app`, and is never asked to sign anything in. */
const fixedSource = (app: BuiltInGoogleApp | null): GoogleSignIn["builtIn"] => ({
  admin: () => (app ? "https://cloud.example" : null), current: () => app, fresh: async () => app, refused: () => false,
  start: async () => { throw new Error("no relay here"); }, token: async () => ({ status: 503, body: { error: "not_set_up" }, retryAfter: null }),
});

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
  await signIn.builtIn.fresh();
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

/** The person's browser approves: Google, then for MausBot's own app the relay and the Cloud's own public callback, or for
 * the person's own app this server's loopback listener. */
async function approve(url: string): Promise<void> {
  let next = url;
  for (let hop = 0; hop < 6; hop++) {
    const answer = await fetch(next, { redirect: "manual" });
    const location = answer.headers.get("location");
    if (!location) return;
    const target = new URL(location, next);
    if (target.origin === FAKE_CLOUD.origin) { await manager.publicCallback(target.host, target.search); return; }
    next = target.toString();
  }
}

/** Turn services on through the card, then sign in on the first that needs it and approve in the "browser". */
async function connect(ids: string[], app: GoogleAppInput | null = OWN, readOnly?: boolean) {
  const chosen = await connection.choose(ids, app, readOnly);
  if (!chosen.ok) throw new Error(chosen.error);
  const first = chosen.status.services.find((each) => each.on && !each.signedIn)!;
  const started = await manager.start(first.name, service(first.id).url);
  await approve(started.authorizationUrl!);
  return settled(first.name, started);
}

async function reconnect(id: string) {
  const current = service(id);
  const started = await manager.start(current.name, current.url);
  await approve(started.authorizationUrl!);
  return settled(current.name, started);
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
    expect(new Set(asked.get("scope")!.split(" "))).toEqual(new Set([...service("gmail").scopes, ...service("calendar").scopes, ...service("drive").scopes, "openid", "email"]));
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
    expect(added.get("scope")!.split(" ").sort()).toEqual([...service("tasks").scopes, "openid", "email"].sort());
    expect(added.get("login_hint")).toBe("ada@example.com");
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

describe("read-only access with a Google app of your own", () => {
  it("asks only for the chosen reads, never joining older grants when adding a service", async () => {
    await setup();
    expect((await connect(["gmail"], OWN, true)).phase).toBe("succeeded");
    expect(google.authorizations[0]!.get("scope")!.split(" ")).toEqual([scope("gmail.readonly"), "openid", "email"]);
    const gmail = service("gmail");
    const first = manager.signInRecord(gmail.name, gmail.url)!.tokens!;
    const token = await manager.accessToken(gmail.name, gmail.url);
    const call = (name: string) => fetch(gmail.url, { method: "POST", headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }) });
    expect((await call("get_thread")).status).toBe(200);
    expect((await call("create_draft")).status).toBe(403);
    await connect(google.services.map((s) => s.id));
    const asked = google.authorizations[1]!;
    expect(asked.has("include_granted_scopes")).toBe(false);
    expect(asked.get("prompt")).toBe("consent");
    const reads = ["gmail.readonly", "calendar.calendarlist.readonly", "calendar.events.freebusy", "calendar.events.readonly",
      "drive.readonly", "documents.readonly", "spreadsheets.readonly", "presentations.readonly", "tasks.readonly",
      "chat.spaces.readonly", "chat.memberships.readonly", "chat.messages.readonly", "directory.readonly", "userinfo.profile", "contacts.readonly"];
    expect(asked.get("scope")!.split(" ").sort()).toEqual([...reads.map(scope), "openid", "email"].sort());
    expect(connection.status()).toMatchObject({ readOnly: true, hasGrant: true, account: "signed-in" });
    expect(manager.signInRecord(gmail.name, gmail.url)!.tokens!.refresh).not.toBe(first.refresh);
    const restarted = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn });
    try { expect(restarted.authState(gmail.name, gmail.url)).toBe("signed-in"); } finally { restarted.dispose(); }
  });

  it("requires Disconnect in either direction and keeps the read-only choice across sign-out", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, builtIn: BUILT_IN });
    expect(await connection.choose(["calendar"], null, true)).toMatchObject({ ok: false, status: 400 });
    await connect(["gmail"]);
    expect(await connection.choose(["gmail"], OWN, true)).toMatchObject({ ok: false, status: 409 });
    await connection.disconnect();
    await connect(["gmail"], OWN, true);
    expect(await connection.choose(["gmail"], OWN, false)).toMatchObject({ ok: false, status: 409 });
    expect((await connection.disconnect()).readOnly).toBe(true);
    await connect(["gmail"], OWN, false);
    expect(google.authorizations.at(-1)!.get("scope")).toContain(scope("gmail.modify"));
  });

  it("cancels a pending full consent, and a moved sign-in leaves the read-only choice here", async () => {
    await setup();
    const gmail = service("gmail");
    await connection.choose(["gmail"], OWN);
    const pending = await manager.start(gmail.name, gmail.url);
    await connection.choose(["gmail"], OWN, true);
    expect(manager.status(gmail.name, pending.flowId)?.phase).toBe("cancelled");
    await connect(["gmail"]);
    expect(google.authorizations[0]!.get("scope")).not.toContain(scope("gmail.modify"));
    manager.forget(gmail.name, true);
    expect(await manager.accessToken(gmail.name, gmail.url)).toBeNull();
    const next = await manager.start(gmail.name, gmail.url);
    expect(new URL(next.authorizationUrl!).searchParams.get("scope")).not.toContain(scope("gmail.modify"));
  });

  it("keeps the earlier grant when consent for an added service is cancelled during exchange", async () => {
    await setup();
    await connect(["gmail"], OWN, true);
    await connection.choose(["gmail", "tasks"], undefined);
    const tasks = service("tasks");
    const next = await manager.start(tasks.name, tasks.url);
    google.options.answerScopes = (scope) => {
      manager.cancelFlow(tasks.name, "loopback", next.flowId);
      return scope;
    };
    await approve(next.authorizationUrl!);
    expect(manager.status(tasks.name, next.flowId)?.phase).toBe("cancelled");
    expect(google.counts.revoke).toBe(0);
    expect(manager.authState("google-gmail", service("gmail").url)).toBe("signed-in");
  });

  it("keeps an earlier entry read-only when a later service cannot be saved", async () => {
    await setup();
    const blocked = () => ({ status: 403, error: "blocked" });
    const partial = createGoogleConnection({ servers: () => cfg.mcpServers, mcpOAuth: manager, google: signIn,
      config: { add: (name, server) => {
        if (name !== "google-gmail") return blocked();
        cfg.mcpServers[name] = server;
        return { status: 201, body: {} };
      }, replace: blocked, test: async () => blocked() } });
    expect(await partial.choose(["gmail", "calendar"], OWN, true)).toMatchObject({ ok: false, status: 403 });
    const gmail = service("gmail");
    const next = await manager.start(gmail.name, gmail.url);
    expect(new URL(next.authorizationUrl!).searchParams.get("scope")).not.toContain(scope("gmail.modify"));
  });

  it("never serves a partial grant to a service missing one of its reads", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, withhold: [scope("calendar.events.readonly")] });
    await connect(["calendar", "gmail"], OWN, true);
    expect(manager.authState("google-gmail", service("gmail").url)).toBe("signed-in");
    expect(manager.authState("google-calendar", service("calendar").url)).toBe("needs-sign-in");
    expect(await manager.accessToken("google-calendar", service("calendar").url)).toBeNull();
  });

  it.each([undefined, scope("gmail.modify"), scope("drive.readonly"), "unknown"])("rejects missing or extra scopes (%s) on sign-in and refresh", async (extra) => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, expiresIn: 60 });
    const altered = (held: string) => extra ? `${held} ${extra}` : undefined;
    google.options.answerScopes = altered;
    expect((await connect(["gmail"], OWN, true)).phase).toBe("failed");
    const gmail = service("gmail");
    expect(manager.signInRecord(gmail.name, gmail.url)?.tokens).toBeUndefined();
    delete google.options.answerScopes;
    await connect(["gmail"]);
    expect(await manager.accessToken(gmail.name, gmail.url)).toBeTruthy();
    google.options.answerScopes = altered;
    expect(await manager.accessToken(gmail.name, gmail.url)).toBeNull();
    expect(manager.signInRecord(gmail.name, gmail.url)).toMatchObject({ state: "needs-sign-in", googleReadOnly: true });
    expect(manager.signInRecord(gmail.name, gmail.url)?.tokens).toBeUndefined();
  });

  it("accepts a narrower valid refresh subset and downgrades only the service that lost a read", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, expiresIn: 60 });
    await connect(["gmail", "calendar"], OWN, true);
    const gmail = service("gmail");
    const calendar = service("calendar");
    const before = manager.signInRecord(gmail.name, gmail.url)!.tokens!.scope!;
    const removed = scope("calendar.events.readonly");
    const expected = before.split(" ").filter((each) => each !== removed).join(" ");
    google.options.answerScopes = (held) => held.split(" ").filter((each) => each !== removed).join(" ");

    expect(await manager.accessToken(gmail.name, gmail.url)).toBeTruthy();
    expect(manager.signInRecord(gmail.name, gmail.url)).toMatchObject({
      state: "signed-in", googleReadOnly: true, tokens: { scope: expected },
    });
    expect(manager.authState(gmail.name, gmail.url)).toBe("signed-in");
    expect(manager.authState(calendar.name, calendar.url)).toBe("needs-sign-in");
    expect(await manager.accessToken(calendar.name, calendar.url)).toBeNull();
    expect(google.counts.refresh).toBe(1);
    expect(google.counts.revoke).toBe(0);
  });

  it("rechecks a narrowed grant for the refreshing and joining services", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, expiresIn: 60 });
    await connect(["gmail", "calendar"], OWN, true);
    const gmail = service("gmail");
    const calendar = service("calendar");
    const removed = scope("calendar.events.readonly");
    google.options.answerScopes = (held) => held.split(" ").filter((each) => each !== removed).join(" ");

    const calendarToken = manager.accessToken(calendar.name, calendar.url);
    const gmailToken = manager.accessToken(gmail.name, gmail.url);

    expect(await calendarToken).toBeNull();
    expect(await gmailToken).toBeTruthy();
    expect(manager.authState(gmail.name, gmail.url)).toBe("signed-in");
    expect(manager.authState(calendar.name, calendar.url)).toBe("needs-sign-in");
    expect(google.counts.refresh).toBe(1);
    expect(google.counts.revoke).toBe(0);
  });

  it.each([
    ["write", scope("gmail.modify")],
    ["wider-read", scope("drive.readonly")],
    ["unknown", "unknown"],
  ])("drops the earlier grant and revokes an explicit %s scope answer at sign-in", async (_kind, extra) => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret } });
    await connect(["gmail"], OWN, true);
    const gmail = service("gmail");
    expect(manager.signInRecord(gmail.name, gmail.url)?.tokens).toBeTruthy();
    google.options.answerScopes = (held) => `${held} ${extra}`;

    const done = await reconnect("gmail");
    expect(done.phase).toBe("failed");
    expect(done.message).toBe(READ_ONLY_REAUTH);
    await vi.waitFor(() => expect(google.counts.revoke).toBe(1));
    expect(manager.signInRecord(gmail.name, gmail.url)).toMatchObject({ state: "needs-sign-in", googleReadOnly: true });
    expect(manager.signInRecord(gmail.name, gmail.url)?.tokens).toBeUndefined();
  });

  it.each([
    ["write", scope("gmail.modify")],
    ["wider-read", scope("drive.readonly")],
    ["unknown", "unknown"],
  ])("revokes an explicit %s scope answer at refresh", async (_kind, extra) => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, expiresIn: 60 });
    await connect(["gmail"], OWN, true);
    const gmail = service("gmail");
    google.options.answerScopes = (held) => `${held} ${extra}`;

    expect(await manager.accessToken(gmail.name, gmail.url)).toBeNull();
    await vi.waitFor(() => expect(google.counts.revoke).toBe(1));
    expect(manager.signInRecord(gmail.name, gmail.url)).toMatchObject({ state: "needs-sign-in", googleReadOnly: true });
    expect(manager.signInRecord(gmail.name, gmail.url)?.tokens).toBeUndefined();
  });

  it("keeps local tokens dropped and the manual-removal error when revocation fails", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, revokeFails: true });
    await connect(["gmail"], OWN, true);
    const gmail = service("gmail");
    google.options.answerScopes = (held) => `${held} ${scope("gmail.modify")}`;

    const done = await reconnect("gmail");
    expect(done.phase).toBe("failed");
    expect(done.message).toBe(READ_ONLY_REAUTH);
    expect(manager.signInRecord(gmail.name, gmail.url)?.tokens).toBeUndefined();
    await vi.waitFor(() => expect(google.counts.revoke).toBe(1));
    expect(manager.signInRecord(gmail.name, gmail.url)).toMatchObject({ state: "needs-sign-in", googleReadOnly: true });
    expect(manager.signInRecord(gmail.name, gmail.url)?.tokens).toBeUndefined();
  });

  it.each([
    ["absent", undefined],
    ["empty", ""],
    ["identity-only", "openid email https://www.googleapis.com/auth/userinfo.email"],
  ])("rejects an %s read-only answer without revocation at refresh or sign-in", async (_kind, answer) => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, expiresIn: 60 });
    await connect(["gmail"], OWN, true);
    const gmail = service("gmail");
    google.options.answerScopes = () => answer;

    expect(await manager.accessToken(gmail.name, gmail.url)).toBeNull();
    expect(google.counts.revoke).toBe(0);
    expect(manager.signInRecord(gmail.name, gmail.url)).toMatchObject({ state: "needs-sign-in", googleReadOnly: true });
    expect(manager.signInRecord(gmail.name, gmail.url)?.tokens).toBeUndefined();

    const done = await reconnect("gmail");
    expect(done.phase).toBe("failed");
    expect(done.message).toBe(READ_ONLY_REAUTH);
    expect(google.counts.revoke).toBe(0);
    expect(manager.signInRecord(gmail.name, gmail.url)?.tokens).toBeUndefined();
  });

  it("revokes discarded tokens once when a cancelled consent has no earlier grant", async () => {
    await setup();
    await connection.choose(["gmail"], OWN, true);
    const gmail = service("gmail");
    const next = await manager.start(gmail.name, gmail.url);
    google.options.answerScopes = (scope) => {
      manager.cancelFlow(gmail.name, "loopback", next.flowId);
      return scope;
    };

    await approve(next.authorizationUrl!);
    expect(manager.status(gmail.name, next.flowId)?.phase).toBe("cancelled");
    await vi.waitFor(() => expect(google.counts.revoke).toBe(1));
    expect(manager.signInRecord(gmail.name, gmail.url)?.tokens).toBeUndefined();
  });

  it("clears stale metadata when the access mode changes without tokens", async () => {
    await setup();
    await connect(["gmail"], OWN, true);
    const gmail = service("gmail");
    manager.markNeedsSignIn(gmail.name, gmail.url);
    expect(manager.signInRecord(gmail.name, gmail.url)).toMatchObject({ clientId: OWN.clientId, account: "ada@example.com" });

    manager.setGoogleReadOnly(false);
    expect(manager.signInRecord(gmail.name, gmail.url)).toEqual({ url: signIn.accountUrl, state: "needs-sign-in" });
    manager.setGoogleReadOnly(true);
    expect(manager.signInRecord(gmail.name, gmail.url)).toEqual({ url: signIn.accountUrl, state: "needs-sign-in", googleReadOnly: true });
  });

  it("keeps a flagged current record when an unflagged record is adopted", async () => {
    await setup();
    const gmail = service("gmail");
    const current = {
      url: signIn.accountUrl, state: "signed-in" as const, clientId: OWN.clientId,
      tokens: { access: "current", scope: scope("gmail.readonly") }, googleReadOnly: true as const,
    };
    expect(manager.adopt(gmail.name, gmail.url, current)).toBe("adopted");
    const incoming = {
      url: signIn.accountUrl, state: "signed-in" as const, clientId: OWN.clientId,
      tokens: { access: "incoming", scope: gmail.scopes.join(" ") },
    };

    expect(manager.adopt(gmail.name, gmail.url, incoming)).toBe("kept");
    expect(manager.signInRecord(gmail.name, gmail.url)).toMatchObject({ googleReadOnly: true, tokens: { access: "current" } });
  });

  it("uses the digest rule when a flagged record replaces a standard current record", async () => {
    await setup();
    const gmail = service("gmail");
    const current = {
      url: signIn.accountUrl, state: "signed-in" as const, clientId: OWN.clientId, tokenEndpoint: `${google.origin}/token`,
      tokens: { access: "current", scope: gmail.scopes.join(" ") },
    };
    expect(manager.adopt(gmail.name, gmail.url, current)).toBe("adopted");
    const changed = { ...current, tokens: { access: "changed", scope: current.tokens.scope }, googleReadOnly: true as const };
    expect(manager.adopt(gmail.name, gmail.url, changed,
      (held) => signInDigest(held.tokens) === signInDigest(changed.tokens))).toBe("kept");
    const matching = { ...current, googleReadOnly: true as const };

    expect(manager.adopt(gmail.name, gmail.url, matching,
      (held) => signInDigest(held.tokens) === signInDigest(matching.tokens))).toBe("adopted");
    expect(manager.signInRecord(gmail.name, gmail.url)).toMatchObject({ googleReadOnly: true, tokens: { access: "current" } });
  });

  it("serves no token for a flagged record with a write scope", async () => {
    await setup();
    const gmail = service("gmail");
    const record = {
      url: signIn.accountUrl, state: "signed-in" as const, clientId: OWN.clientId, tokenEndpoint: `${google.origin}/token`,
      tokens: { access: "write", refresh: "write-refresh", scope: `${scope("gmail.readonly")} ${scope("gmail.modify")}` },
      googleReadOnly: true as const,
    };
    expect(manager.adopt(gmail.name, gmail.url, record)).toBe("adopted");

    expect(manager.authState(gmail.name, gmail.url)).toBe("needs-sign-in");
    expect(await manager.accessToken(gmail.name, gmail.url)).toBeNull();
    expect(google.counts.refresh).toBe(0);
  });

  it("pins the complete read catalog for all nine services", () => {
    expect(Object.fromEntries(GOOGLE_SERVICES.map((each) => [each.id, googleReadScopes(each)]))).toEqual({
      gmail: [scope("gmail.readonly")],
      calendar: [scope("calendar.calendarlist.readonly"), scope("calendar.events.freebusy"), scope("calendar.events.readonly")],
      drive: [scope("drive.readonly")],
      docs: [scope("drive.readonly"), scope("documents.readonly")],
      sheets: [scope("drive.readonly"), scope("spreadsheets.readonly")],
      slides: [scope("drive.readonly"), scope("presentations.readonly")],
      tasks: [scope("tasks.readonly")],
      chat: [scope("chat.spaces.readonly"), scope("chat.memberships.readonly"), scope("chat.messages.readonly")],
      contacts: [scope("directory.readonly"), scope("userinfo.profile"), scope("contacts.readonly")],
    });
  });
});

describe("which Google app signs in", () => {
  it("prefers the person's own app, then OpenMausBot's, and has none with both empty", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, builtIn: BUILT_IN });
    const clients = (name: string, url: string) => (cfg.mcpServers[name] as { url?: string; oauth?: never } | undefined)?.url === url ? (cfg.mcpServers[name] as { oauth?: never }).oauth : undefined;
    // MausBot's own app has no secret in the app: the relay holds it.
    expect(googleClient(signIn, clients)).toMatchObject({ clientId: BUILT_IN.clientId });
    expect(googleClient(signIn, clients)).not.toHaveProperty("clientSecret");
    expect(connection.status().app).toEqual({ source: "built-in" });
    await connection.choose(["drive"], OWN);
    expect(googleClient(signIn, clients)).toEqual(OWN);
    expect(connection.status().app).toEqual({ source: "own", clientId: OWN.clientId });
    await connection.choose(["drive"], null);
    expect(connection.status().app).toEqual({ source: "built-in" });
    expect(googleClient({ ...signIn, builtIn: fixedSource(null) }, clients)).toBeNull();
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
    // One someone set up under the name before it was kept stays theirs to change.
    const older = { type: "http" as const, url: "https://drive.example.com/mcp", headers: {}, enabled: true };
    expect(parseMcpServerMutation("google-drive", { url: "https://drive.example.com/v2/mcp" }, older)).toMatchObject({ ok: true });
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
    const failed = "HTTP 401 dialing https://gmailmcp.googleapis.com/mcp/v1";
    const line = mcpToolProblem("mcp__google-gmail__search_threads", false, failed, { "google-gmail": { url: GOOGLE_SERVICES[0]!.url } }, "en");
    expect(line.problem).toMatch(/Use this client for an AI-powered agent/);
    expect(line.problem).toMatch(/^Google turned down Gmail’s sign-in/);
    // A server of the person's own that had the name first is not the Google card's.
    const theirs = mcpToolProblem("mcp__google-gmail__search_threads", false, failed, { "google-gmail": { url: "https://mail.example.com/mcp" } }, "en");
    expect(theirs.problem).not.toMatch(/AI-powered agent/);
    const plain = mcpToolProblem("mcp__docs__x", false, "HTTP 401 dialing https://example.com", ["docs"], "en");
    expect(plain.problem).not.toMatch(/AI-powered agent/);
  });
});

describe("what Google granted, and to whom", () => {
  it("counts only what Google names: a grant ended at Google leaves its services signed out", async () => {
    await setup();
    await connect(["gmail"]);
    expect(connection.status().email).toBe("ada@example.com");
    google.endGrant(OWN.clientId);
    await connect(["gmail", "tasks"], { clientId: OWN.clientId, clientSecret: true });
    expect(manager.authState("google-tasks", service("tasks").url)).toBe("signed-in");
    expect(manager.authState("google-gmail", service("gmail").url)).toBe("needs-sign-in");
    expect(connection.status()).toMatchObject({ account: "needs-sign-in", email: "ada@example.com" });
  });

  it("replaces the sign-in when another Google account comes back, and never joins the two", async () => {
    await setup();
    await connect(["gmail"]);
    const ada = manager.signInRecord("google-gmail", service("gmail").url)!.tokens!;
    google.account = "bob@example.com";
    await connect(["gmail", "tasks"], { clientId: OWN.clientId, clientSecret: true });
    expect(google.authorizations[1]!.get("login_hint")).toBe("ada@example.com");
    const record = manager.signInRecord("google-tasks", service("tasks").url)!;
    expect(record.account).toBe("bob@example.com");
    expect(record.tokens!.refresh).not.toBe(ada.refresh);
    expect(manager.authState("google-tasks", service("tasks").url)).toBe("signed-in");
    expect(manager.authState("google-gmail", service("gmail").url)).toBe("needs-sign-in");
  });

  it("renews a refused token once per service, not once for every service that shares it", async () => {
    await setup();
    await connect(["gmail", "drive"]);
    expect(await manager.tokenRefused("google-gmail", service("gmail").url)).toBe("refreshed");
    expect(await manager.tokenRefused("google-drive", service("drive").url)).toBe("refreshed");
    expect(await manager.tokenRefused("google-gmail", service("gmail").url)).toBe("again");
  });
});

describe("ending the Google sign-in", () => {
  it("writes every entry before telling Google: a failed write leaves the person signed in", async () => {
    await setup();
    await connect(["gmail"]);
    const config = { add: () => ({ status: 500, error: "disk full" }), replace: () => ({ status: 500, error: "disk full" }), test: async () => ({ status: 500, error: "x" }) };
    const failing = createGoogleConnection({ servers: () => cfg.mcpServers, config, mcpOAuth: manager, google: signIn });
    expect(await failing.choose([], undefined)).toMatchObject({ ok: false, error: "disk full" });
    expect(await failing.choose(["gmail"], { clientId: "new.apps.googleusercontent.com", clientSecret: "GOCSPX-new" })).toMatchObject({ ok: false });
    expect(google.counts.revoke).toBe(0);
    expect(manager.authState("google-gmail", service("gmail").url)).toBe("signed-in");
  });

  it("signs out here and says so when Google can't be told", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, revokeFails: true });
    await connect(["gmail"]);
    const status = await connection.disconnect();
    expect(google.counts.revoke).toBe(1);
    expect(status.revokeFailed).toBe(true);
    expect(manager.signInRecord("google-gmail", service("gmail").url)).toBeUndefined();
  });

  it("lets go of the whole sign-in when it moves to the person's Cloud, without ending it at Google", async () => {
    await setup();
    await connect(["gmail", "drive"]);
    const cloud = new McpOAuthManager({ file: join(dir, "cloud.json"), google: signIn, clients: (name) => (cfg.mcpServers[name] as { oauth?: never } | undefined)?.oauth });
    try {
      const record = manager.signInRecord("google-gmail", service("gmail").url)!;
      expect(cloud.adopt("google-gmail", service("gmail").url, record)).toBe("adopted");
      expect(cloud.adopt("google-drive", service("drive").url, record)).toBe("kept");
      const sources = { config: cfg as never, mcpSignIn: (name: string, url: string) => manager.signInRecord(name, url), forgetSignIn: (name: string) => manager.forget(name, true) };
      expect(releaseConnection("mcp:google-gmail", signInDigest(record.tokens), sources)).toEqual({ ok: true, release: { released: true } });
      expect(releaseConnection("mcp:google-drive", signInDigest(record.tokens), sources)).toEqual({ ok: true, release: { released: true } });
      expect(JSON.parse(readFileSync(join(dir, "mcp-oauth.json"), "utf8")).servers).toEqual({});
      // Disconnect on the side that let go ends nothing at Google: the Cloud still holds it.
      expect((await connection.disconnect()).revokeFailed).toBeUndefined();
      expect(google.counts.revoke).toBe(0);
      expect(await cloud.accessToken("google-drive", service("drive").url)).toBeTruthy();
      expect(cloud.authState("google-gmail", service("gmail").url)).toBe("signed-in");
    } finally {
      cloud.dispose();
    }
  });
});

describe("where the Google card is offered", () => {
  it("is refused on a Team Cloud", async () => {
    await setup();
    const route = createGoogleRoutes({ servers: () => cfg.mcpServers, config: { add: () => ({ status: 500, error: "x" }), replace: () => ({ status: 500, error: "x" }), test: async () => ({ status: 500, error: "x" }) }, mcpOAuth: manager, google: signIn, teamCloud: true });
    const answers: Array<[number, unknown]> = [];
    await route({ req: { headers: {} }, res: { setHeader: () => {} }, url: new URL("http://x/api/mcp/google"), path: "/api/mcp/google", method: "GET",
      auth: { kind: "loopback", trust: "owner", scopes: ["admin"] }, json: (_res: unknown, status: number, body: unknown) => { answers.push([status, body]); }, readBody: async () => ({}) } as never);
    expect(answers).toEqual([[409, { error: GOOGLE_NOT_ON_TEAM, code: "team-cloud" }]]);
  });

  it("mounts each service that is on in a bot's turn with the Google token, on a personal Cloud or desktop", async () => {
    await setup();
    await connect(["gmail", "calendar"]);
    const host = createTeamConnectionsHost({
      team: null, dataDir: dir, cfg: () => cfg as never, adminOrigin: "https://cloud.example.test", harnessUrl: "http://127.0.0.1:1",
      audienceOf: () => "team", requester: () => null, mint: () => "tok", mcpOAuth: manager,
      botMcp: () => Object.fromEntries(Object.entries(cfg.mcpServers).map(([name, raw]) => [name, { type: "http" as const, url: (raw as { url: string }).url, headers: {} }])),
      isOwnerLive: () => true, brokerUrl: () => null, composio: { configured: () => false } as never,
    });
    const mounted = await host.turnMcp({ id: "bot-1", name: "Ada's bot" } as never, "thread-1", "gen-1");
    expect(Object.keys(mounted).sort()).toEqual(["google-calendar", "google-gmail"]);
    const token = await manager.accessToken("google-gmail", service("gmail").url);
    for (const spec of Object.values(mounted)) expect("headers" in spec && spec.headers.Authorization).toBe(`Bearer ${token}`);
  });
});

describe("a refusal that signing in again won't fix", () => {
  it("is kept when the person tests again before a fresh Bearer could be tried", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, notForAgents: [OWN.clientId] });
    await connect(["gmail"]);
    expect(connection.status().problem).toBeUndefined();
    await connection.check(new AbortController().signal);
    expect(connection.status().problem).toBe("agent-app");
    expect(await connection.check(new AbortController().signal)).toEqual({ ok: false, problem: "agent-app" });
    expect(connection.status().problem, "the same Bearer is refused again").toBe("agent-app");
  });

  it("is kept until a call works or the person signs in again", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, notForAgents: [OWN.clientId] });
    await connect(["gmail"]);
    expect(connection.status().problem).toBeUndefined();
    await connection.check(new AbortController().signal);
    expect(connection.status().problem).toBe("agent-app");
    const reloaded = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn });
    expect(reloaded.signInRecord("google-gmail", service("gmail").url)!.refused).toBe("agent-app");
    reloaded.dispose();
    google.options.notForAgents = [];
    expect(await connection.check(new AbortController().signal)).toEqual({ ok: true });
    expect(connection.status().problem).toBeUndefined();
  });
});

describe("the built-in Google app", () => {
  const asked = (index: number) => new Set(google.authorizations[index]!.get("scope")!.split(" "));

  it("asks only for what Google approved for it, and counts a service signed in with that part", async () => {
    await setup({ builtIn: BUILT_IN });
    await connect(["drive", "docs", "calendar"], null);
    expect(asked(0)).toEqual(new Set([scope("drive.file"), scope("documents.readonly"), scope("documents"), ...service("calendar").scopes, "openid", "email"]));
    for (const id of ["drive", "docs", "calendar"]) expect(manager.authState(`google-${id}`, service(id).url)).toBe("signed-in");
    const status = connection.status();
    expect(status.account).toBe("signed-in");
    expect(status.services.find((each) => each.id === "drive")).toMatchObject({ limited: true, signedIn: true });
    expect(status.services.find((each) => each.id === "calendar")!.limited).toBeUndefined();
    expect(status.services.find((each) => each.id === "chat")!.limited).toBe(true);
  });

  it("doesn't offer Gmail at all: the card says it needs the person's own app", async () => {
    await setup({ builtIn: BUILT_IN });
    expect(connection.status().services.find((each) => each.id === "gmail")).toMatchObject({ ownAppOnly: true });
    expect(await connection.choose(["gmail", "tasks"], null)).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/^Gmail needs your own Google app/) });
    expect(cfg.mcpServers).toEqual({});
  });

  it("signs in again with the full lists when the person's own app takes over, and with the approved part when it goes", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, builtIn: BUILT_IN });
    await connect(["drive"], null);
    expect(manager.authState("google-drive", service("drive").url)).toBe("signed-in");
    // The person's own app: the built-in sign-in ends, and Drive is not shown signed in with a part of its scopes.
    const own = await connection.choose(["drive", "gmail"], OWN);
    expect(own.ok && own.status.services.find((each) => each.id === "drive")).toMatchObject({ signedIn: false });
    expect(own.ok && own.status.services.some((each) => each.limited || each.ownAppOnly)).toBe(false);
    expect(google.counts.revoke).toBe(1);
    await connect(["drive", "gmail"], { clientId: OWN.clientId, clientSecret: true });
    expect(asked(1)).toEqual(new Set([...service("drive").scopes, ...service("gmail").scopes, "openid", "email"]));
    expect(manager.authState("google-drive", service("drive").url)).toBe("signed-in");
    // Back to the built-in app: Gmail must go off first, and Drive signs in again with its approved part.
    expect(await connection.choose(["drive", "gmail"], null)).toMatchObject({ ok: false, status: 409 });
    const back = await connection.choose(["drive"], null);
    expect(back.ok && back.status.services.find((each) => each.id === "drive")).toMatchObject({ signedIn: false, limited: true });
    expect(google.counts.revoke).toBe(2);
    await connect(["drive"], null);
    expect(asked(2)).toEqual(new Set([scope("drive.file"), "openid", "email"]));
    expect(manager.authState("google-drive", service("drive").url)).toBe("signed-in");
  });

  it("never counts a built-in sign-in for a service it doesn't offer, nor a part list for the person's own app", async () => {
    await setup({ builtIn: BUILT_IN });
    await connect(["drive"], null);
    const record = manager.signInRecord("google-drive", service("drive").url)!;
    expect(googleServiceGranted(signIn, service("gmail"), { ...record, tokens: { ...record.tokens!, scope: service("gmail").scopes.join(" ") } })).toBe(false);
    expect(googleServiceGranted(signIn, service("drive"), { ...record, clientId: OWN.clientId, tokenEndpoint: `${google.origin}/token` })).toBe(false);
    // A relay sign-in stays the built-in app's after the relay's client id changed: it still refreshes there.
    expect(googleServiceGranted(signIn, service("drive"), { ...record, clientId: "rotated.apps.googleusercontent.com" })).toBe(true);
  });

  it("says a call the built-in app can't make needs the person's own app, only when Google names the missing scope", () => {
    const drive = service("drive");
    const builtIn = { "google-drive": { url: GOOGLE_SERVICES.find((each) => each.id === "drive")!.url, oauth: { scopes: [...drive.scopes] } } };
    const own = { "google-drive": { ...builtIn["google-drive"], oauth: { clientId: OWN.clientId, scopes: [...drive.scopes] } } };
    const missing = "Request had insufficient authentication scopes.";
    const refused = "HTTP 403 dialing https://drivemcp.googleapis.com/mcp/v1";
    const scopeLine = /^Drive can’t do that with the built-in Google app\./;
    const problem = (output: string, configured: Record<string, unknown>, app: BuiltInGoogleApp | null = RELAY_APP) =>
      mcpToolProblem("mcp__google-drive__search_files", false, output, configured, "en", app).problem;
    expect(problem(missing, builtIn)).toMatch(scopeLine);
    expect(problem("Error: insufficient_scope", { "google-drive": { ...builtIn["google-drive"], oauth: { clientId: BUILT_IN.clientId, scopes: [] } } })).toMatch(scopeLine);
    // A bare 403 may be an API turned off, and a 401 the AI-agent refusal: neither is a missing scope.
    expect(problem(refused, builtIn)).not.toMatch(scopeLine);
    expect(problem("HTTP 401 dialing https://drivemcp.googleapis.com/mcp/v1", builtIn)).toMatch(/AI-powered agent/);
    // The person's own app, or no built-in app at all: never the built-in app's line.
    expect(problem(missing, own)).toBeUndefined();
    expect(problem(missing, builtIn, null)).toBeUndefined();
    // Calendar gets its whole list from the built-in app.
    const calendar = { "google-calendar": { url: GOOGLE_SERVICES.find((each) => each.id === "calendar")!.url, oauth: { scopes: [] } } };
    expect(mcpToolProblem("mcp__google-calendar__list_events", false, missing, calendar, "en", RELAY_APP).problem).toBeUndefined();
  });

  it("lets the person's own app take Gmail alone, and never takes the built-in client as their own", async () => {
    await setup({ clients: { [OWN.clientId]: OWN.clientSecret }, builtIn: BUILT_IN });
    expect(connection.status().builtInOffers).not.toContain("gmail");
    expect(await connection.choose(["gmail"], { clientId: BUILT_IN.clientId, clientSecret: BUILT_IN.clientSecret })).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(/^That's MausBot's own Google app/) });
    const done = await connect(["gmail"], OWN);
    expect(done.phase).toBe("succeeded");
    expect(asked(0)).toEqual(new Set([...service("gmail").scopes, "openid", "email"]));
    expect(connection.status()).toMatchObject({ account: "signed-in", app: { source: "own", clientId: OWN.clientId } });
    // An entry naming the built-in client by hand is the built-in app, as the sign-in itself decides.
    cfg.mcpServers["google-gmail"] = { ...(cfg.mcpServers["google-gmail"] as object), oauth: { clientId: BUILT_IN.clientId, clientSecret: BUILT_IN.clientSecret, scopes: [...service("gmail").scopes] } };
    const status = connection.status();
    expect(status.app).toEqual({ source: "built-in" });
    expect(status.services.find((each) => each.id === "gmail")).toMatchObject({ ownAppOnly: true });
  });

  it("leaves a service the built-in app doesn't offer out of its sign-in, even when it is still on", () => {
    const real = (id: string) => GOOGLE_SERVICES.find((each) => each.id === id)!;
    // Gmail left on from the person's own app, who is now on the built-in one.
    const entries: Record<string, { scopes: string[] }> = { "google-gmail": { scopes: [...real("gmail").scopes] }, "google-drive": { scopes: [...real("drive").scopes] } };
    const fake: GoogleSignIn = { ...GOOGLE_SIGN_IN, builtIn: fixedSource(RELAY_APP) };
    const request = googleRequest(fake, (name) => entries[name], undefined);
    expect("error" in request).toBe(false);
    if (!("error" in request)) {
      expect(request.client.clientId).toBe(BUILT_IN.clientId);
      expect(new Set(request.client.scopes)).toEqual(new Set([scope("drive.file"), "openid", "email"]));
    }
    expect(googleRequest(fake, (name) => name === "google-gmail" ? entries[name] : undefined, undefined)).toEqual({ error: "nothing-on" });
  });

  it("asks only for an added service's approved scopes under the built-in app", async () => {
    await setup({ builtIn: BUILT_IN });
    await connect(["drive"], null);
    // Calendar turned on later, keeping the app as it is.
    expect((await connection.choose(["drive", "calendar"], undefined)).ok).toBe(true);
    const started = await manager.start("google-calendar", service("calendar").url);
    await approve(started.authorizationUrl!);
    expect((await settled("google-calendar", started)).phase).toBe("succeeded");
    const added = google.authorizations[1]!;
    expect(added.get("client_id")).toBe(BUILT_IN.clientId);
    expect(new Set(added.get("scope")!.split(" "))).toEqual(new Set([...service("calendar").scopes, "openid", "email"]));
    expect(added.has("prompt")).toBe(false);
    expect(added.get("login_hint")).toBe("ada@example.com");
    expect(manager.authState("google-calendar", service("calendar").url)).toBe("signed-in");
    expect(manager.authState("google-drive", service("drive").url)).toBe("signed-in");
  });
});

vi.setConfig({ testTimeout: 20_000 });
