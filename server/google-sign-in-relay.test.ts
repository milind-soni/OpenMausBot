import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GOOGLE_ACCOUNT_URL, GOOGLE_SERVICES } from "../shared/google-mcp.ts";
import { createGoogleConnection } from "./google-connection.ts";
import { createBuiltInGoogleSource, parseRelayConfig, RELAY_CONFIG_FRESH_MS } from "./google-sign-in-relay.ts";
import { createMcpConfig } from "./host/mcp-config.ts";
import type { TeamConnectionsHost } from "./host/team-connections-host.ts";
import { McpOAuthManager, type McpSignInStatus } from "./mcp-oauth.ts";
import type { GoogleSignIn } from "./mcp-oauth-google.ts";
import { isRemoteMcpServer, listMcpServers, parseStoredMcpServer } from "./mcp-registry.ts";
import { startFakeGoogle, type FakeGoogle, type FakeGoogleOptions } from "./testing/fake-google.ts";
import { withFreeSignInPort } from "./testing/ports.ts";

// MausBot's own Google app, through the Cloud Admin's sign-in relay (server/google-sign-in-relay.ts): a Web client whose
// secret only the relay holds. The fake relay (testing/fake-google-relay.ts) signs its own state, checks the return address,
// and passes Google's answers back unchanged.

const BUILT_IN = { clientId: "mausbot.apps.googleusercontent.com", clientSecret: "GOCSPX-only-on-the-admin" };
const OWN = { clientId: "own-app.apps.googleusercontent.com", clientSecret: "GOCSPX-own-secret" };
const known = GOOGLE_SERVICES.map((service) => service.id);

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

/** Turn services on with MausBot's own app and approve in the "browser": Google, then the relay, then the listener. */
async function connect(ids: string[]) {
  const chosen = await connection.choose(ids, undefined);
  if (!chosen.ok) throw new Error(chosen.error);
  const first = chosen.status.services.find((each) => each.on && !each.signedIn)!;
  const started = await manager.start(first.name, service(first.id).url);
  await fetch(started.authorizationUrl!, { redirect: "follow" });
  return settled(manager, first.name, started);
}

/** Follows the browser's redirects up to the address that leaves the fakes (the app's own callback). */
async function follow(url: string): Promise<string> {
  let next = url;
  for (let hop = 0; hop < 5; hop++) {
    const answer = await fetch(next, { redirect: "manual" });
    const location = answer.headers.get("location");
    if (!location) throw new Error(`no redirect from ${next}: ${answer.status}`);
    if (!location.startsWith(google.origin)) return location;
    next = location;
  }
  throw new Error("too many redirects");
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

describe("the relay's config", () => {
  const body = (extra: object = {}) => ({
    ready: true, clientId: BUILT_IN.clientId, issuer: "https://accounts.google.com", start: "https://cloud.example/api/google-sign-in/start",
    tokenEndpoint: "https://cloud.example/api/google-sign-in/token", revocationEndpoint: "https://oauth2.googleapis.com/revoke",
    identityScopes: ["openid", "email"], services: [{ id: "drive", scopes: ["https://www.googleapis.com/auth/drive.file"] }, { id: "maps", scopes: ["x"] }], ...extra,
  });
  const answer = (status: number, json: unknown) => new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });

  it("keeps only the services the app knows, and the relay's own start and token addresses", () => {
    expect(parseRelayConfig(body(), "https://cloud.example", known)).toMatchObject({ clientId: BUILT_IN.clientId, services: { drive: ["https://www.googleapis.com/auth/drive.file"] }, cloudReturn: false });
    expect(parseRelayConfig(body(), "https://cloud.example", known)!.services).not.toHaveProperty("maps");
    expect(parseRelayConfig(body({ tokenEndpoint: "https://elsewhere.example/api/google-sign-in/token" }), "https://cloud.example", known)).toBeNull();
    expect(parseRelayConfig(body({ returns: ["loopback", "cloud"] }), "https://cloud.example", known)!.cloudReturn).toBe(true);
    expect(parseRelayConfig(body({ returns: ["loopback"] }), "https://cloud.example", known)!.cloudReturn).toBe(false);
    expect(parseRelayConfig({ ready: false, error: "not_set_up" }, "https://cloud.example", known)).toBeNull();
  });

  it("is ready, not set up, or kept through an outage, and asked again only after five minutes", async () => {
    let clock = 1_000_000;
    let next: () => Response = () => answer(200, body());
    const fetcher = vi.fn(async () => next());
    const file = join(dir, "google-sign-in.json");
    const source = createBuiltInGoogleSource({ origin: "https://cloud.example", file, known, fetch: fetcher as never, now: () => clock });
    expect((await source.fresh())?.clientId).toBe(BUILT_IN.clientId);
    expect(readFileSync(file, "utf8")).not.toContain("secret");
    // The Admin is down: the last good copy stays, and an existing built-in sign-in keeps counting.
    next = () => { throw new TypeError("fetch failed"); };
    clock += RELAY_CONFIG_FRESH_MS;
    expect((await source.fresh())?.clientId).toBe(BUILT_IN.clientId);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await source.fresh();
    expect(fetcher).toHaveBeenCalledTimes(2);
    // A restart while the Admin is still down: the copy on disk.
    const restarted = createBuiltInGoogleSource({ origin: "https://cloud.example", file, known, fetch: fetcher as never, now: () => clock });
    expect((await restarted.fresh())?.clientId).toBe(BUILT_IN.clientId);
    // With nothing kept, an outage is simply no built-in app: the card asks for the person's own.
    const fresh = createBuiltInGoogleSource({ origin: "https://cloud.example", file: null, known, fetch: fetcher as never, now: () => clock });
    expect(await fresh.fresh()).toBeNull();
    // The relay's own "not set up" clears it, on disk too.
    next = () => answer(503, { ready: false, error: "not_set_up" });
    clock += RELAY_CONFIG_FRESH_MS;
    expect(await source.fresh()).toBeNull();
    const after = createBuiltInGoogleSource({ origin: "https://cloud.example", file, known, fetch: (async () => { throw new TypeError("offline"); }) as never, now: () => clock });
    expect(await after.fresh()).toBeNull();
  });

  it("offers the card's one-button sign-in only while the relay is set up", async () => {
    await setup();
    expect((await connection.load()).app).toEqual({ source: "built-in" });
    google.relay.ready = false;
    const notSetUp = { ...google.signIn, builtIn: createBuiltInGoogleSource({ origin: google.origin, file: null, known }) };
    const card = createGoogleConnection({ servers: () => cfg.mcpServers, config: { add: () => ({ status: 500, error: "x" }), replace: () => ({ status: 500, error: "x" }), test: async () => ({ status: 500, error: "x" }) }, mcpOAuth: manager, google: notSetUp });
    expect((await card.load()).app).toEqual({ source: "none" });
    google.relay.ready = true;
    google.relay.down = true;
    const offline = { ...google.signIn, builtIn: createBuiltInGoogleSource({ origin: google.origin, file: null, known }) };
    const unreached = createGoogleConnection({ servers: () => cfg.mcpServers, config: { add: () => ({ status: 500, error: "x" }), replace: () => ({ status: 500, error: "x" }), test: async () => ({ status: 500, error: "x" }) }, mcpOAuth: manager, google: offline });
    expect((await unreached.load()).app).toEqual({ source: "none" });
  });
});

describe("signing in with MausBot's own Google app", () => {
  it("starts at the relay, returns to this server's own listener, and exchanges the code there without a secret", async () => {
    await setup();
    const done = await connect(["calendar", "drive"]);
    expect(done.phase).toBe("succeeded");
    const [start] = google.relay.starts;
    expect(start).toMatchObject({ services: ["calendar", "drive"], consent: true });
    expect(start!.returnTo).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp-oauth\/callback$/);
    expect(start!.loginHint).toBeUndefined();
    expect(String(start!.codeChallenge)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Google saw the relay's own redirect address and the relay's signed state, never the app's.
    const asked = google.authorizations[0]!;
    expect(asked.get("redirect_uri")).toBe(`${google.origin}/api/google-sign-in/callback`);
    expect(asked.get("state")).not.toBe(start!.state);
    expect(asked.get("prompt")).toBe("consent");
    const exchange = google.relay.tokenRequests[0]!;
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("code_verifier")).toBeTruthy();
    expect(exchange.has("client_secret")).toBe(false);
    for (const id of ["calendar", "drive"]) expect(manager.authState(`google-${id}`, service(id).url)).toBe("signed-in");
    expect(manager.signInRecord("google-drive", service("drive").url)).toMatchObject({ clientId: BUILT_IN.clientId, tokenEndpoint: `${google.origin}/api/google-sign-in/token` });
    // The secret is never in the app: not in what it stores, nor in anything it sent.
    expect(readFileSync(join(dir, "mcp-oauth.json"), "utf8")).not.toContain(BUILT_IN.clientSecret);
    expect(JSON.stringify([google.relay.starts, google.relay.tokenRequests.map(String), cfg])).not.toContain(BUILT_IN.clientSecret);
    // Called from the server, never as a browser: no Origin and no Sec-Fetch-Site, which the relay refuses.
    expect(google.relay.browserHeaders).toEqual([]);
  });

  it("adds a service with only that service, the account as a hint, and no consent asked again", async () => {
    await setup();
    await connect(["drive"]);
    await connect(["drive", "tasks"]);
    expect(google.relay.starts[1]).toMatchObject({ services: ["tasks"], loginHint: "ada@example.com" });
    expect(google.relay.starts[1]!.consent).toBeUndefined();
    expect(manager.authState("google-tasks", service("tasks").url)).toBe("signed-in");
    expect(manager.authState("google-drive", service("drive").url)).toBe("signed-in");
  });

  it("refreshes through the relay, waits as long as it asks, keeps the sign-in through an outage, and ends it on invalid_grant", async () => {
    await setup({ builtIn: BUILT_IN, expiresIn: 60 });
    await connect(["calendar"]);
    const url = service("calendar").url;
    expect(await manager.accessToken("google-calendar", url)).toBeTruthy();
    expect(google.relay.tokenRequests.at(-1)!.get("grant_type")).toBe("refresh_token");
    // 429 slow_down: the sign-in stays, and nothing is asked again until the wait is over.
    // The token still has a minute left, so it serves meanwhile.
    google.relay.failToken = { status: 429, error: "slow_down", retryAfter: "120" };
    const current = manager.signInRecord("google-calendar", url)!.tokens!.access;
    const asked = google.relay.tokenRequests.length;
    expect(await manager.accessToken("google-calendar", url)).toBe(current);
    expect(await manager.accessToken("google-calendar", url)).toBe(current);
    expect(google.relay.tokenRequests).toHaveLength(asked + 1);
    expect(manager.authState("google-calendar", url)).toBe("signed-in");
    // 502 from a relay that can't reach Google: kept, and tried again on the next turn.
    const second = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(second);
    google.relay.failToken = { status: 502, error: "temporarily_unavailable" };
    expect(await second.accessToken("google-calendar", url)).toBe(current);
    expect(second.authState("google-calendar", url)).toBe("signed-in");
    google.relay.failToken = null;
    const renewed = await second.accessToken("google-calendar", url);
    expect(renewed).toBeTruthy();
    expect(renewed).not.toBe(current);
    // Google ended the grant: signed out, as for any sign-in.
    google.endGrant(BUILT_IN.clientId);
    expect(await second.tokenRefused("google-calendar", url)).toBe("ended");
    expect(second.authState("google-calendar", url)).toBe("needs-sign-in");
  });

  it("revokes at Google directly with the token alone", async () => {
    await setup();
    await connect(["drive"]);
    expect((await connection.disconnect()).revokeFailed).toBeUndefined();
    expect(google.counts.revoke).toBe(1);
    expect(google.relay.tokenRequests.every((form) => form.get("grant_type") !== "revoke")).toBe(true);
  });

  it("says plainly when the relay refuses a service or can't be reached", async () => {
    await setup();
    expect((await connection.choose(["drive"], undefined)).ok).toBe(true);
    delete google.relay.services.drive;
    await expect(manager.start("google-drive", service("drive").url)).rejects.toThrow(/doesn't offer one of the services/);
    google.relay.down = true;
    await expect(manager.start("google-drive", service("drive").url)).rejects.toThrow(/can't be reached right now/);
  });

  it("keeps the sign-in through a relay that can't serve for a moment, and names an unapproved grant at the exchange", async () => {
    await setup({ builtIn: BUILT_IN, expiresIn: 60 });
    await connect(["calendar"]);
    const url = service("calendar").url;
    google.relay.failToken = { status: 503, error: "temporarily_unavailable" };
    const second = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), google: signIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(second);
    await second.accessToken("google-calendar", url);
    expect(second.authState("google-calendar", url)).toBe("signed-in");
    // The exchange refused for a scope never offered: no tokens, and what to do.
    google.relay.failToken = { status: 400, error: "invalid_scope" };
    expect((await connection.choose(["calendar", "tasks"], undefined)).ok).toBe(true);
    const started = await manager.start("google-tasks", service("tasks").url);
    await fetch(started.authorizationUrl!, { redirect: "follow" });
    const done = await settled(manager, "google-tasks", started);
    expect(done).toMatchObject({ phase: "failed", message: expect.stringMatching(/^This sign-in included something MausBot's Google app isn't approved for\. Remove MausBot at myaccount\.google\.com\/permissions/) });
    expect(manager.authState("google-calendar", url)).toBe("signed-in");
  });

  it("is told to paste back when the relay won't return to a Cloud", async () => {
    await setup();
    google.relay.cloudReturn = true;
    const cloudSignIn = { ...signIn, builtIn: createBuiltInGoogleSource({ origin: google.origin, file: null, known }) };
    await cloudSignIn.builtIn.fresh();
    google.relay.cloudReturn = false;
    const cloud = new McpOAuthManager({ file: join(dir, "cloud.json"), google: cloudSignIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(cloud);
    expect((await connection.choose(["tasks"], undefined)).ok).toBe(true);
    await expect(cloud.start("google-tasks", service("tasks").url, undefined, "s", { remote: true, origin: "https://ada.cloud.example" })).rejects.toThrow(/give you an address to paste back/);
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
});

describe("a browser on another computer", () => {
  it("finishes from the pasted address of this server's own listener", async () => {
    await setup();
    expect((await connection.choose(["calendar"], undefined)).ok).toBe(true);
    const started = await manager.start("google-calendar", service("calendar").url, undefined, "session-1", { remote: true, origin: "https://ada.cloud.example" });
    expect(started.pasteBack).toBe(true);
    expect(google.relay.starts[0]!.returnTo).toMatch(/^http:\/\/127\.0\.0\.1:/);
    const pasted = await follow(started.authorizationUrl!);
    expect(pasted.startsWith(String(google.relay.starts[0]!.returnTo))).toBe(true);
    expect((await manager.completeCallback("google-calendar", started.flowId, pasted, "session-1")).phase).toBe("succeeded");
    expect(manager.authState("google-calendar", service("calendar").url)).toBe("signed-in");
  });

  it("returns to the Cloud's own public callback once the relay offers it", async () => {
    await setup();
    google.relay.cloudReturn = true;
    const cloudSignIn = { ...signIn, builtIn: createBuiltInGoogleSource({ origin: google.origin, file: null, known }) };
    await cloudSignIn.builtIn.fresh();
    const cloud = new McpOAuthManager({ file: join(dir, "cloud.json"), google: cloudSignIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(cloud);
    expect((await connection.choose(["tasks"], undefined)).ok).toBe(true);
    const started = await cloud.start("google-tasks", service("tasks").url, undefined, "session-1", { remote: true, origin: "https://ada.cloud.example" });
    expect(google.relay.starts[0]!.returnTo).toBe("https://ada.cloud.example/mcp-oauth/callback");
    expect(started.pasteBack).toBeUndefined();
    const back = new URL(await follow(started.authorizationUrl!));
    expect(back.origin).toBe("https://ada.cloud.example");
    expect((await cloud.publicCallback("ada.cloud.example", back.search)).status).toBe(200);
    expect(cloud.authState("google-tasks", service("tasks").url)).toBe("signed-in");
  });
});

describe("a sign-in moved to the person's Cloud", () => {
  it("keeps refreshing there through the relay, even before the Cloud has heard from it", async () => {
    await setup({ builtIn: BUILT_IN, expiresIn: 60 });
    await connect(["calendar", "drive"]);
    const record = manager.signInRecord("google-calendar", service("calendar").url)!;
    // The Cloud has not reached the relay yet: what the sign-in was granted still counts.
    google.relay.down = true;
    const cloudSignIn = { ...signIn, builtIn: createBuiltInGoogleSource({ origin: google.origin, file: null, known }) };
    await cloudSignIn.builtIn.fresh();
    const cloud = new McpOAuthManager({ file: join(dir, "cloud.json"), google: cloudSignIn, clients: clientsOf(() => cfg.mcpServers) });
    others.push(cloud);
    expect(cloud.adopt("google-calendar", service("calendar").url, record)).toBe("adopted");
    manager.forget("google-calendar", true);
    expect(cloud.authState("google-calendar", service("calendar").url)).toBe("signed-in");
    expect(cloud.authState("google-drive", service("drive").url)).toBe("signed-in");
    google.relay.down = false;
    const before = google.relay.tokenRequests.length;
    const token = await cloud.accessToken("google-drive", service("drive").url);
    expect(token).toBeTruthy();
    expect(google.relay.tokenRequests).toHaveLength(before + 1);
    expect(google.relay.tokenRequests.at(-1)!.get("grant_type")).toBe("refresh_token");
  });
});

vi.setConfig({ testTimeout: 20_000 });
