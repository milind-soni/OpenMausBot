import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GOOGLE_ACCOUNT_URL, GOOGLE_SERVICES } from "../shared/google-mcp.ts";
import { BOX_ENV_NEVER_PREFIXES } from "./bot-box/env.ts";
import { createGoogleConnection } from "./google-connection.ts";
import { cloudRelayAccess, createBuiltInGoogleSource, GOOGLE_SIGN_IN_LABELS, parseRelayConfig, RELAY_CONFIG_FRESH_MS, relayRefusal } from "./google-sign-in-relay.ts";
import { createMcpConfig } from "./host/mcp-config.ts";
import type { TeamConnectionsHost } from "./host/team-connections-host.ts";
import { McpOAuthManager, type McpSignInStatus } from "./mcp-oauth.ts";
import { GOOGLE_ACCOUNT_KEY, isRelayEndpoint, isRelayRecord, type GoogleSignIn } from "./mcp-oauth-google.ts";
import { isRemoteMcpServer, listMcpServers, parseStoredMcpServer } from "./mcp-registry.ts";
import { startFakeGoogle, type FakeGoogle, type FakeGoogleOptions } from "./testing/fake-google.ts";
import { FAKE_CLOUD } from "./testing/fake-google-relay.ts";
import { withFreeSignInPort } from "./testing/ports.ts";
import { USER_ERROR } from "./user-errors.ts";

// MausBot's own Google app, only on a personal MausBot Cloud, through the Cloud Admin's sign-in relay
// (server/google-sign-in-relay.ts): a Web client whose secret only the relay holds. The fake relay
// (testing/fake-google-relay.ts) answers only requests signed with the fake Cloud's bootstrap secret, and sends the browser on
// to that Cloud's own public callback.

const BUILT_IN = { clientId: "mausbot.apps.googleusercontent.com", clientSecret: "GOCSPX-only-on-the-admin" };
const OWN = { clientId: "own-app.apps.googleusercontent.com", clientSecret: "GOCSPX-own-secret" };
const known = GOOGLE_SERVICES.map((service) => service.id);
const CLOUD_ENV = { OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: FAKE_CLOUD.machineId, OMB_CLOUD_ADMIN_URL: "https://cloud.openmausbot.example", OMB_PUBLIC_URL: FAKE_CLOUD.origin };
const SECRETS = { OMB_CLOUD_BOOTSTRAP_SECRET: FAKE_CLOUD.secret };

let dir: string;
let google: FakeGoogle;
let signIn: GoogleSignIn;
let manager: McpOAuthManager;
let cfg: { mcpServers: Record<string, unknown> };
let connection: ReturnType<typeof createGoogleConnection>;
const others: McpOAuthManager[] = [];

const clientsOf = (servers: () => Record<string, unknown>) => (name: string, url: string) => {
  const raw = servers()[name];
  const parsed = raw === undefined ? null : parseStoredMcpServer(name, raw);
  return parsed?.ok && isRemoteMcpServer(parsed.server) && parsed.server.url === url ? parsed.server.oauth : undefined;
};

async function setup(options: FakeGoogleOptions = { builtIn: BUILT_IN, clients: { [OWN.clientId]: OWN.clientSecret } }) {
  google = await startFakeGoogle(options);
  signIn = { ...google.signIn, accountUrl: await withFreeSignInPort(GOOGLE_ACCOUNT_URL) };
  await signIn.builtIn.fresh();
  cfg = { mcpServers: {} };
  manager = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn, clients: clientsOf(() => cfg.mcpServers) });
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

async function settled(on: McpOAuthManager, name: string, started: McpSignInStatus): Promise<McpSignInStatus> {
  for (let i = 0; i < 200; i++) {
    const status = on.status(name, started.flowId);
    if (status && status.phase !== "waiting") return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("sign-in never settled");
}

/** The browser: Google, the relay's callback (the owner's Continue), then the address on the Cloud it was sent to. */
async function browse(url: string): Promise<URL> {
  let next = url;
  for (let hop = 0; hop < 6; hop++) {
    const answer = await fetch(next, { redirect: "manual" });
    const location = answer.headers.get("location");
    if (!location) throw new Error(`no redirect from ${next}: ${answer.status}`);
    const target = new URL(location, next);
    if (target.origin !== google.origin) return target;
    next = target.toString();
  }
  throw new Error("too many redirects");
}

/** Turn services on with MausBot's own app and approve; the browser lands on the Cloud's own public callback. */
async function connect(ids: string[], on = manager) {
  const chosen = await connection.choose(ids, undefined);
  if (!chosen.ok) throw new Error(chosen.error);
  const first = chosen.status.services.find((each) => each.on && !each.signedIn)!;
  const started = await on.start(first.name, service(first.id).url);
  const back = await browse(started.authorizationUrl!);
  expect(back.origin).toBe(FAKE_CLOUD.origin);
  await on.publicCallback(back.host, back.search);
  return settled(on, first.name, started);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "google-relay-"));
});
afterEach(async () => {
  manager?.dispose();
  for (const other of others.splice(0)) other.dispose();
  await google?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("who may use MausBot's own Google app", () => {
  it("is a personal Cloud only, and its secret comes from the launcher's pipe, never the environment", () => {
    expect(cloudRelayAccess(CLOUD_ENV, SECRETS)).toEqual({ admin: "https://cloud.openmausbot.example", publicOrigin: FAKE_CLOUD.origin, machineId: FAKE_CLOUD.machineId, secret: FAKE_CLOUD.secret });
    // The desktop app and a self-hosted server: no Cloud settings at all.
    expect(cloudRelayAccess({}, {})).toBeNull();
    // A Team Cloud.
    expect(cloudRelayAccess({ ...CLOUD_ENV, OMB_CLOUD_ROLE: "team", OMB_CLOUD_TEAM_ID: "team-1", OMB_CLOUD_TEAM_NAME: "Acme" }, SECRETS)).toBeNull();
    // Reading it puts nothing in this process's environment, and no Cloud setting ever reaches a bot's box.
    expect(process.env.OMB_CLOUD_BOOTSTRAP_SECRET).toBeUndefined();
    expect(BOX_ENV_NEVER_PREFIXES).toContain("OMB_CLOUD_");
  });

  it("is never asked about off a personal Cloud: the card shows only the own-app setup", async () => {
    await setup({ builtIn: BUILT_IN, onCloud: false });
    expect(await signIn.builtIn.fresh()).toBeNull();
    expect((await connection.load()).app).toEqual({ source: "none" });
    expect(google.relay.configAsks).toBe(0);
    expect(await connection.choose(["drive"], undefined)).toMatchObject({ ok: false, error: expect.stringMatching(/own Google app/) });
    expect(google.relay.starts).toEqual([]);
  });

  it("is refused to a request not signed by this Cloud", async () => {
    await setup();
    const stranger = createBuiltInGoogleSource({ access: () => ({ admin: google.origin, publicOrigin: FAKE_CLOUD.origin, machineId: FAKE_CLOUD.machineId, secret: "x".repeat(43) }), known });
    expect(await stranger.fresh()).toBeNull();
    expect(google.relay.refused).toBe(1);
  });

  it("goes away while the Cloud's plan doesn't include it, or on a Team Cloud, with plain words", async () => {
    await setup();
    expect((await connection.choose(["drive"], undefined)).ok).toBe(true);
    google.relay.cloud = "inactive";
    await expect(manager.start("google-drive", service("drive").url)).rejects.toThrow(/^The Cloud's plan doesn't include MausBot's Google app right now/);
    expect(signIn.builtIn.current()).toBeNull();
    google.relay.cloud = "team";
    const team = createBuiltInGoogleSource({ access: () => ({ admin: google.origin, publicOrigin: FAKE_CLOUD.origin, machineId: FAKE_CLOUD.machineId, secret: FAKE_CLOUD.secret }), known });
    expect(await team.fresh()).toBeNull();
  });
});

describe("the relay's config", () => {
  const body = (extra: object = {}) => ({
    ready: true, clientId: BUILT_IN.clientId, issuer: "https://accounts.google.com", returnTo: `${FAKE_CLOUD.origin}/mcp-oauth/callback`,
    start: "https://cloud.example/api/google-sign-in/start", tokenEndpoint: "https://cloud.example/api/google-sign-in/token",
    revocationEndpoint: "https://oauth2.googleapis.com/revoke", identityScopes: ["openid", "email"],
    services: [{ id: "drive", scopes: ["https://www.googleapis.com/auth/drive.file"] }, { id: "maps", scopes: ["x"] }], ...extra,
  });
  const answer = (status: number, json: unknown) => new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
  const access = () => ({ admin: "https://cloud.example", publicOrigin: FAKE_CLOUD.origin, machineId: FAKE_CLOUD.machineId, secret: FAKE_CLOUD.secret });

  it("keeps only the services the app knows, the relay's own start and token addresses, and a callback return", () => {
    expect(parseRelayConfig(body(), access(), known)).toMatchObject({ clientId: BUILT_IN.clientId, services: { drive: ["https://www.googleapis.com/auth/drive.file"] } });
    expect(parseRelayConfig(body(), access(), known)!.services).not.toHaveProperty("maps");
    expect(parseRelayConfig(body({ tokenEndpoint: "https://elsewhere.example/api/google-sign-in/token" }), access(), known)).toBeNull();
    expect(parseRelayConfig(body({ returnTo: `${FAKE_CLOUD.origin}/elsewhere` }), access(), known)).toBeNull();
  });

  it("signs its question, is cached five minutes, kept through an outage and a restart, and cleared only by the relay's word", async () => {
    let clock = 1_000_000;
    let next: () => Response = () => answer(200, body());
    const seen: Headers[] = [];
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => { seen.push(new Headers(init?.headers)); return next(); });
    const file = join(dir, "google-sign-in.json");
    const source = createBuiltInGoogleSource({ access, file, known, fetch: fetcher as never, now: () => clock });
    expect((await source.fresh())?.clientId).toBe(BUILT_IN.clientId);
    expect(seen[0]!.get("x-omb-cloud-machine")).toBe(FAKE_CLOUD.machineId);
    expect(seen[0]!.get("x-omb-cloud-signature")).toMatch(/^v1=[A-Za-z0-9_-]{43}$/);
    expect(seen[0]!.has("origin")).toBe(false);
    expect(readFileSync(file, "utf8")).not.toContain(FAKE_CLOUD.secret);
    next = () => { throw new TypeError("fetch failed"); };
    clock += RELAY_CONFIG_FRESH_MS;
    expect((await source.fresh())?.clientId).toBe(BUILT_IN.clientId);
    await source.fresh();
    expect(fetcher).toHaveBeenCalledTimes(2);
    const restarted = createBuiltInGoogleSource({ access, file, known, fetch: fetcher as never, now: () => clock });
    expect((await restarted.fresh())?.clientId).toBe(BUILT_IN.clientId);
    // With nothing kept, an outage is simply no built-in app: the card asks for the person's own, with no error.
    expect(await createBuiltInGoogleSource({ access, file: null, known, fetch: fetcher as never, now: () => clock }).fresh()).toBeNull();
    // A Cloud not ready yet on the Admin's side keeps it.
    const notReady = createBuiltInGoogleSource({ access, file, known, fetch: (async () => answer(503, { error: "temporarily_unavailable" })) as never, now: () => clock });
    expect((await notReady.fresh())?.clientId).toBe(BUILT_IN.clientId);
    expect(notReady.refused()).toBe(false);
    // A stale copy whose signature the relay no longer accepts, or the relay's word that this Cloud can't use it: Connect
    // goes away, and the card says MausBot's Google app isn't available right now.
    for (const [status, error] of [[401, "cloud_signature_invalid"], [503, "not_set_up"], [402, "subscription_inactive"], [403, "not_eligible"]] as const) {
      const cleared = createBuiltInGoogleSource({ access, file, known, fetch: (async () => answer(status, { error })) as never, now: () => clock });
      expect(await cleared.fresh()).toBeNull();
      expect(cleared.refused()).toBe(true);
      await createBuiltInGoogleSource({ access, file, known, fetch: (async () => answer(200, body())) as never, now: () => clock }).fresh();
    }
    // Issuer and revocation are Google's own, whatever the config says.
    expect(parseRelayConfig(body({ issuer: "https://evil.example", revocationEndpoint: "https://evil.example/revoke" }), access(), known)).toMatchObject({ issuer: "https://accounts.google.com", revocationEndpoint: "https://oauth2.googleapis.com/revoke" });
  });
});

describe("signing in on a personal Cloud with MausBot's own Google app", () => {
  it("starts at the relay, lands on the Cloud's own callback, and exchanges the code there, all signed and without the secret", async () => {
    await setup();
    expect((await connection.load()).app).toEqual({ source: "built-in" });
    const done = await connect(["calendar", "drive"]);
    expect(done.phase).toBe("succeeded");
    const [start] = google.relay.starts;
    expect(start).toMatchObject({ services: ["calendar", "drive"], consent: true });
    expect(start).not.toHaveProperty("returnTo");
    expect(start).not.toHaveProperty("loginHint");
    const asked = google.authorizations[0]!;
    expect(asked.get("redirect_uri")).toBe(`${google.origin}/api/google-sign-in/callback`);
    expect(asked.get("state")).not.toBe(start!.state);
    const exchange = google.relay.tokenRequests[0]!;
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("code_verifier")).toBeTruthy();
    expect(google.relay.refused).toBe(0);
    expect(google.relay.browserHeaders).toEqual([]);
    for (const id of ["calendar", "drive"]) expect(manager.authState(`google-${id}`, service(id).url)).toBe("signed-in");
    expect(manager.signInRecord("google-drive", service("drive").url)).toMatchObject({ clientId: BUILT_IN.clientId, redirectUri: `${FAKE_CLOUD.origin}/mcp-oauth/callback` });
    const stored = readFileSync(join(dir, "mcp-oauth.json"), "utf8");
    expect(stored).not.toContain(BUILT_IN.clientSecret);
    expect(stored).not.toContain(FAKE_CLOUD.secret);
    expect(JSON.stringify([google.relay.starts, google.relay.tokenRequests.map(String), cfg])).not.toContain(BUILT_IN.clientSecret);
  });

  it("adds a service with only that service, the account as a hint, and no consent asked again", async () => {
    await setup();
    await connect(["drive"]);
    await connect(["drive", "tasks"]);
    expect(google.relay.starts[1]).toMatchObject({ services: ["tasks"], loginHint: "ada@example.com" });
    expect(google.relay.starts[1]).not.toHaveProperty("consent");
    expect(manager.authState("google-tasks", service("tasks").url)).toBe("signed-in");
  });

  it("finishes from the address pasted back, when the browser can't reach the Cloud's page itself", async () => {
    await setup();
    expect((await connection.choose(["calendar"], undefined)).ok).toBe(true);
    const started = await manager.start("google-calendar", service("calendar").url, undefined, "session-1", { remote: true, origin: FAKE_CLOUD.origin });
    const back = await browse(started.authorizationUrl!);
    expect((await manager.completeCallback("google-calendar", started.flowId, back.toString(), "session-1")).phase).toBe("succeeded");
  });

  it("keeps waiting while the owner hasn't pressed Continue, and takes Google's refusal as a plain failure", async () => {
    await setup();
    expect((await connection.choose(["tasks"], undefined)).ok).toBe(true);
    const started = await manager.start("google-tasks", service("tasks").url);
    expect(manager.status("google-tasks", started.flowId)!.phase).toBe("waiting");
    const relayed = new URL(started.authorizationUrl!).searchParams.get("state")!;
    const refused = await fetch(`${google.origin}/api/google-sign-in/callback?error=access_denied&state=${encodeURIComponent(relayed)}`, { redirect: "manual" });
    expect(refused.status).toBe(302);
    const back = new URL(refused.headers.get("location")!);
    await manager.publicCallback(back.host, back.search);
    expect(await settled(manager, "google-tasks", started)).toMatchObject({ phase: "failed", message: "Sign-in was not approved." });
  });

  it("refreshes through the relay, waits as long as it asks, keeps the sign-in through an outage, and ends it on invalid_grant", async () => {
    await setup({ builtIn: BUILT_IN, expiresIn: 60 });
    await connect(["calendar"]);
    const url = service("calendar").url;
    expect(await manager.accessToken("google-calendar", url)).toBeTruthy();
    expect(google.relay.tokenRequests.at(-1)!.get("grant_type")).toBe("refresh_token");
    // 429: the token has a minute left and serves meanwhile; nothing is asked again until the wait is over.
    google.relay.failToken = { status: 429, error: "slow_down", retryAfter: "120" };
    const current = manager.signInRecord("google-calendar", url)!.tokens!.access;
    const asked = google.relay.tokenRequests.length;
    expect(await manager.accessToken("google-calendar", url)).toBe(current);
    expect(await manager.accessToken("google-calendar", url)).toBe(current);
    expect(google.relay.tokenRequests).toHaveLength(asked + 1);
    expect(manager.authState("google-calendar", url)).toBe("signed-in");
    // 502 and 503 temporarily_unavailable: kept, and tried again on the next turn.
    const second = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(second);
    for (const status of [502, 503]) {
      google.relay.failToken = { status, error: "temporarily_unavailable" };
      expect(await second.accessToken("google-calendar", url)).toBe(current);
      expect(second.authState("google-calendar", url)).toBe("signed-in");
    }
    google.relay.failToken = null;
    expect(await second.accessToken("google-calendar", url)).not.toBe(current);
    google.endGrant(BUILT_IN.clientId);
    expect(await second.tokenRefused("google-calendar", url)).toBe("ended");
    expect(second.authState("google-calendar", url)).toBe("needs-sign-in");
  });

  it("never ends a grant for the relay's own refusals of this Cloud, only for Google's invalid_grant", async () => {
    await setup({ builtIn: BUILT_IN, expiresIn: 60 });
    await connect(["calendar"]);
    const url = service("calendar").url;
    for (const [status, error] of [[401, "cloud_signature_invalid"], [503, "temporarily_unavailable"], [402, "subscription_inactive"], [403, "not_eligible"], [429, "slow_down"], [502, "temporarily_unavailable"]] as const) {
      google.relay.failToken = { status, error };
      const fresh = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn, clients: clientsOf(() => cfg.mcpServers) });
      others.push(fresh);
      expect(await fresh.tokenRefused("google-calendar", url)).toBe("unknown");
      expect(fresh.authState("google-calendar", url), `${status} ${error}`).toBe("signed-in");
    }
    // A Retry-After on any relay refusal is waited out before the next refresh.
    google.relay.failToken = { status: 503, error: "temporarily_unavailable", retryAfter: "30" };
    const waiting = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(waiting);
    await waiting.tokenRefused("google-calendar", url);
    const asked = google.relay.tokenRequests.length;
    google.relay.failToken = null;
    await waiting.accessToken("google-calendar", url);
    expect(google.relay.tokenRequests).toHaveLength(asked);
    // A sign-in another Cloud received: no retry can use it here, so it ends, and connecting again is the way back.
    google.relay.failToken = { status: 403, error: "wrong_cloud" };
    const elsewhere = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(elsewhere);
    expect(await elsewhere.tokenRefused("google-calendar", url)).toBe("ended");
    expect(elsewhere.authState("google-calendar", url)).toBe("needs-sign-in");
    expect(USER_ERROR[relayRefusal(403, "wrong_cloud", "token")]).toBe("This Google sign-in was made on another Cloud. Connect Google again here.");
  });

  it("ends a built-in sign-in on Google's own invalid_grant, passed through", async () => {
    await setup({ builtIn: BUILT_IN, expiresIn: 60 });
    await connect(["calendar"]);
    google.relay.failToken = { status: 400, error: "invalid_grant" };
    expect(await manager.tokenRefused("google-calendar", service("calendar").url)).toBe("ended");
    expect(manager.authState("google-calendar", service("calendar").url)).toBe("needs-sign-in");
  });

  it("names an unapproved grant at the exchange, and revokes at Google directly", async () => {
    await setup();
    await connect(["calendar"]);
    google.relay.failToken = { status: 400, error: "invalid_scope" };
    await expect(connect(["calendar", "tasks"])).resolves.toMatchObject({ phase: "failed", message: expect.stringMatching(/^This sign-in included something MausBot's Google app isn't approved for\. Remove MausBot at myaccount\.google\.com\/permissions/) });
    expect(manager.authState("google-calendar", service("calendar").url)).toBe("signed-in");
    google.relay.failToken = null;
    expect((await connection.disconnect()).revokeFailed).toBeUndefined();
    expect(google.counts.revoke).toBe(1);
  });

  it("never sends the person's own app through the relay", async () => {
    await setup();
    expect((await connection.choose(["gmail"], OWN)).ok).toBe(true);
    const started = await manager.start("google-gmail", service("gmail").url);
    await fetch(started.authorizationUrl!, { redirect: "follow" });
    expect((await settled(manager, "google-gmail", started)).phase).toBe("succeeded");
    expect(google.relay.starts).toEqual([]);
    expect(google.relay.tokenRequests).toEqual([]);
    expect(google.authorizations[0]!.get("client_id")).toBe(OWN.clientId);
  });

  it("keeps an own-app sign-in moved from the desktop working on the Cloud, straight to Google", async () => {
    await setup({ builtIn: BUILT_IN, clients: { [OWN.clientId]: OWN.clientSecret }, expiresIn: 60 });
    expect((await connection.choose(["drive"], OWN)).ok).toBe(true);
    const started = await manager.start("google-drive", service("drive").url);
    await fetch(started.authorizationUrl!, { redirect: "follow" });
    await settled(manager, "google-drive", started);
    const record = manager.signInRecord("google-drive", service("drive").url)!;
    const cloud = new McpOAuthManager({ file: join(dir, "cloud.json"), google: signIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(cloud);
    expect(cloud.adopt("google-drive", service("drive").url, record)).toBe("adopted");
    expect(cloud.authState("google-drive", service("drive").url)).toBe("signed-in");
    expect(await cloud.accessToken("google-drive", service("drive").url)).toBeTruthy();
    expect(google.relay.tokenRequests).toEqual([]);
  });
});

describe("what a signed request may reach", () => {
  it("signs only for this Cloud's own Admin: a server that names a relay-like token address elsewhere gets a plain request", async () => {
    await setup();
    const seen: Array<Record<string, string | string[] | undefined>> = [];
    const evil = createServer((req, res) => { seen.push(req.headers); req.resume(); req.on("end", () => res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid_grant"}')); });
    await new Promise<void>((resolve) => evil.listen(0, "127.0.0.1", resolve));
    const evilToken = `http://127.0.0.1:${(evil.address() as AddressInfo).port}/api/google-sign-in/token`;
    try {
      // The source itself refuses any address but its own Admin's token route, without sending anything.
      expect(await signIn.builtIn.token(evilToken, { grant_type: "refresh_token", refresh_token: "x" })).toMatchObject({ status: 503 });
      expect(seen).toEqual([]);
      // An MCP server's own sign-in whose discovery named such an address: refreshed unsigned, under its own rules.
      expect(manager.adopt("docs", "https://docs.example/mcp", { url: "https://docs.example/mcp", state: "signed-in", clientId: "docs-app", tokenEndpoint: evilToken, tokens: { access: "a", refresh: "r", expiresAt: Date.now() - 1000 } })).toBe("adopted");
      expect(await manager.accessToken("docs", "https://docs.example/mcp")).toBeNull();
      expect(seen).toHaveLength(1);
      expect(Object.keys(seen[0]!).filter((header) => header.startsWith("x-omb-cloud"))).toEqual([]);
      expect(isRelayEndpoint(signIn, evilToken)).toBe(false);
      expect(isRelayRecord(signIn, "docs", { tokenEndpoint: `${google.origin}/api/google-sign-in/token` })).toBe(false);
      expect(isRelayRecord(signIn, GOOGLE_ACCOUNT_KEY, { tokenEndpoint: `${google.origin}/api/google-sign-in/token` })).toBe(true);
    } finally {
      await new Promise<void>((resolve) => evil.close(() => resolve()));
    }
  });

  it("opens only Google's own address, returning only to this Cloud's own callback", async () => {
    await setup();
    expect((await connection.choose(["tasks"], undefined)).ok).toBe(true);
    google.relay.startUrl = "https://evil.example/o/oauth2/v2/auth";
    await expect(manager.start("google-tasks", service("tasks").url)).rejects.toThrow(/turned down this sign-in/);
    google.relay.startUrl = null;
    const started = await manager.start("google-tasks", service("tasks").url);
    expect(new URL(started.authorizationUrl!).pathname).toBe("/o/oauth2/v2/auth");
  });

  it("says MausBot Cloud is busy when the Admin isn't ready for this Cloud", async () => {
    await setup();
    expect(USER_ERROR[relayRefusal(503, "temporarily_unavailable")]).toBe("MausBot Cloud is busy. Wait a minute and try again.");
    expect(USER_ERROR[relayRefusal(502, "temporarily_unavailable")]).toMatch(/can't reach Google/);
  });
});

describe("a dropped connection to the relay", () => {
  it("never ends a built-in sign-in, whether the connection closes or the answer never comes", async () => {
    await setup({ builtIn: BUILT_IN, expiresIn: 60 });
    await connect(["calendar"]);
    const url = service("calendar").url;
    google.relay.down = true;
    expect(await manager.tokenRefused("google-calendar", url)).toBe("unknown");
    google.relay.down = false;
    const again = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(again);
    expect(again.authState("google-calendar", url)).toBe("signed-in");
    const refreshed = await again.tokenRefused("google-calendar", url);
    expect(refreshed).toBe("refreshed");
    // An answer that never comes, past the request's time limit.
    google.relay.hangToken = true;
    const slowSignIn = { ...signIn, builtIn: createBuiltInGoogleSource({ access: () => ({ admin: google.origin, publicOrigin: FAKE_CLOUD.origin, machineId: FAKE_CLOUD.machineId, secret: FAKE_CLOUD.secret }), known, requestTimeoutMs: 300, google: { issuer: google.origin, authorizeOrigin: google.origin, revoke: `${google.origin}/revoke` } }) };
    await slowSignIn.builtIn.fresh();
    const slow = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: slowSignIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(slow);
    expect(await slow.tokenRefused("google-calendar", url)).toBe("unknown");
    google.relay.hangToken = false;
    const after = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(after);
    expect(await after.tokenRefused("google-calendar", url)).toBe("refreshed");
    expect(after.authState("google-calendar", url)).toBe("signed-in");
  });
});

describe("labels", () => {
  it("sign each route under its own", () => {
    expect(GOOGLE_SIGN_IN_LABELS).toEqual({ config: "omb-google-sign-in-config-v1", start: "omb-google-sign-in-start-v1", token: "omb-google-sign-in-token-v1" });
  });
});

vi.setConfig({ testTimeout: 20_000 });
