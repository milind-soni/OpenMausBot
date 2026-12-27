import { mkdtempSync, rmSync } from "node:fs";
import { channel } from "node:diagnostics_channel";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { McpOAuthManager, withMcpSignIn, type McpRefreshOutcome } from "./mcp-oauth.ts";
import { McpOAuthStore, type McpOAuthRecord } from "./mcp-oauth-store.ts";
import { createSignedInMcp } from "./signed-in-mcp.ts";
import { PeopleConnections } from "./team-connections.ts";

const resource = "https://docs.example.test/mcp";

/** One token request as Node's fetch makes it: connecting until `connect`, then sent until `answer`. */
interface Attempt {
  refresh: string | null;
  signal: AbortSignal;
  connect(): void;
  answer(status: number, body: unknown): void;
  cannotConnect(): void;
}

let directory: string;
let manager: McpOAuthManager;
let attempts: Attempt[];
let events: McpRefreshOutcome[];

const open = (reconnectWaitMs = 0) => new McpOAuthManager({
  file: join(directory, "oauth.json"), reconnectWaitMs, onRefresh: (_name, outcome) => events.push(outcome),
});
const record = (label: string, expiresAt = Date.now() - 1, url = resource): McpOAuthRecord => ({
  url, state: "signed-in", clientId: "fixture-client", tokenEndpoint: "https://auth.example.test/token",
  tokens: { access: `${label}-access`, refresh: `${label}-refresh`, expiresAt },
});
const token = (url = resource) => manager.accessToken("docs", url);
const renewed = (attempt: Attempt, label: string) => attempt.answer(200, { access_token: `${label}-access`, refresh_token: `${label}-refresh`, expires_in: 3600 });

/** Past a wait of 0 ms started before this one. */
const waitElapsed = () => new Promise((resolve) => setTimeout(resolve, 0));

async function outage(): Promise<void> {
  const first = token();
  attempts.at(-1)!.cannotConnect();
  expect(await first).toBeNull();
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "mcp-reconnect-"));
  attempts = [];
  events = [];
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    const request = {};
    channel("undici:request:create").publish({ request });
    return new Promise<Response>((resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      attempts.push({
        refresh: new URLSearchParams(String(init.body)).get("refresh_token"),
        signal: init.signal!,
        connect: () => channel("undici:client:sendHeaders").publish({ request }),
        answer: (status, body) => {
          channel("undici:client:sendHeaders").publish({ request });
          resolve(new Response(JSON.stringify(body), { status }));
        },
        cannotConnect: () => reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })),
      });
    });
  });
  manager = open();
  manager.adopt("docs", resource, record("old"));
});

afterEach(() => {
  manager.dispose();
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

it("after a renewal that could not connect, messages go on while one renewal continues, and its late token is used next", async () => {
  await outage();
  expect(await token()).toBeNull();
  expect(await Promise.all([token(), token()])).toEqual([null, null]);
  expect(attempts, "the first, and one shared by every message since").toHaveLength(2);
  expect(manager.authState("docs", resource)).toBe("signed-in");

  renewed(attempts[1]!, "new");
  await vi.waitFor(() => expect(events).toEqual(["unreachable", "refreshed"]));
  expect(await token()).toBe("new-access");
  expect(attempts).toHaveLength(2);
});

it("waits for the answer of a slow endpoint once it is connected, also right after an outage", async () => {
  manager.dispose();
  manager = open(60_000);
  await outage();
  const slow = token();
  let settled = false;
  void slow.then(() => { settled = true; });
  attempts[1]!.connect();
  await new Promise((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  renewed(attempts[1]!, "new");
  expect(await slow).toBe("new-access");
});

it("does not remember an endpoint that answered without a token", async () => {
  const first = token();
  attempts[0]!.answer(503, { error: "temporarily_unavailable" });
  expect(await first).toBeNull();
  const second = token();
  await waitElapsed();
  renewed(attempts[1]!, "new");
  expect(await second).toBe("new-access");
});

it("uses a token that is still valid for a moment while the endpoint cannot be reached", async () => {
  manager.adopt("docs", resource, record("short", Date.now() + 60_000), () => true);
  const first = token();
  attempts[0]!.cannotConnect();
  expect(await first).toBe("short-access");
  expect(await token()).toBe("short-access");
});

it("puts a message given the old token behind the sign-in's own address, also when the renewal finishes before it starts", async () => {
  const since = 1_700_000_000_000;
  manager.adopt("docs", resource, { ...record("short", Date.now() + 60_000), signedInAt: since }, () => true);
  const first = token();
  attempts[0]!.cannotConnect();
  await first;
  const custom = await withMcpSignIn({ docs: { type: "http", url: resource, headers: {} } }, manager);
  expect(custom.docs).toMatchObject({ headers: { Authorization: "Bearer short-access" } });
  renewed(attempts[1]!, "new");
  await vi.waitFor(() => expect(events).toEqual(["unreachable", "refreshed"]));

  const relay = createSignedInMcp({
    server: async () => undefined, signIn: () => ({ oauth: manager, person: null }), mint: () => "conversation-bearer", holder: () => null, origin: "http://127.0.0.1:1",
  });
  const mounts = () => relay.mounts(custom, { botId: "bot", threadId: "thread", generation: "turn" });
  expect(mounts().docs).toMatchObject({ url: expect.stringMatching(new RegExp(`^http://127\\.0\\.0\\.1:1/.*/${since}$`)), headers: { authorization: "Bearer conversation-bearer" } });

  manager.adopt("docs", resource, { ...record("again", Date.now() + 3_600_000), signedInAt: since + 1 }, () => true);
  expect(mounts(), "a new sign-in never gave out that token").toEqual({});
});

it("does not take a token given out by an earlier sign-in for one of the sign-in moved here in its place, neither with a date", async () => {
  manager.adopt("docs", resource, record("short", Date.now() + 60_000), () => true);
  const first = token();
  attempts[0]!.cannotConnect();
  await first;
  expect(await token()).toBe("short-access");
  manager.adopt("docs", resource, record("moved", Date.now() + 3_600_000), () => true);
  expect(manager.renewableSince("docs", resource, "short-access")).toBeNull();
  expect(manager.renewableSince("docs", resource, "moved-access")).toBe(0);
});

it.each([
  ["signing out", () => { void manager.signOut("docs", resource); }],
  ["removing the server", () => { manager.forget("docs"); }],
  ["signing in again", () => { manager.adopt("docs", resource, record("again"), () => true); }],
])("does not hand out the old token after %s while a message waits", async (_what, change) => {
  manager.adopt("docs", resource, record("short", Date.now() + 60_000), () => true);
  const first = token();
  attempts[0]!.cannotConnect();
  expect(await first).toBe("short-access");
  const waiting = token();
  change();
  expect(await waiting).toBeNull();
});

it.each([
  ["signing out", () => { void manager.signOut("docs", resource); manager.adopt("docs", resource, record("old")); }, resource],
  ["removing the server", () => { manager.forget("docs"); manager.adopt("docs", resource, record("old")); }, resource],
  ["signing in again", () => { manager.adopt("docs", resource, record("again"), () => true); }, resource],
  ["changing the address", () => { manager.adopt("docs", "https://other.example.test/mcp", record("old", Date.now() - 1, "https://other.example.test/mcp")); }, "https://other.example.test/mcp"],
])("forgets the outage on %s", async (_what, change, url) => {
  await outage();
  change();
  const next = token(url);
  await waitElapsed();
  renewed(attempts.at(-1)!, "new");
  expect(await next).toBe("new-access");
});

it("forgets the outage once a renewal succeeds", async () => {
  await outage();
  expect(await token()).toBeNull();
  attempts[1]!.answer(200, { access_token: "brief-access", refresh_token: "next-refresh", expires_in: 1 });
  await vi.waitFor(() => expect(events).toContain("refreshed"));
  const next = token();
  await waitElapsed();
  renewed(attempts[2]!, "new");
  expect(await next).toBe("new-access");
});

it("leaves the server out of the turn, without asking for a new sign-in", async () => {
  await outage();
  const servers = { docs: { type: "http" as const, url: resource, headers: {} } };
  expect(await withMcpSignIn(servers, manager)).toEqual({});
  expect(manager.authState("docs", resource)).toBe("signed-in");
});

it("keeps the sign-in when the app quits while still connecting, and never sends that request", async () => {
  await outage();
  expect(await token()).toBeNull();
  manager.dispose();
  expect(attempts[1]!.signal.aborted).toBe(true);

  manager = open();
  const next = token();
  expect(attempts[2]!.refresh).toBe("old-refresh");
  renewed(attempts[2]!, "new");
  expect(await next).toBe("new-access");
});

it("does not take back a request that had left when the app quits", async () => {
  void token();
  attempts[0]!.connect();
  manager.dispose();
  expect(attempts[0]!.signal.aborted).toBe(false);

  manager = open();
  expect(await token()).toBeNull();
  expect(attempts).toHaveLength(1);
});

it("does not take back a request it cannot tell from a sent one when the app quits", async () => {
  vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
  void token();
  manager.dispose();

  manager = open();
  expect(await token()).toBeNull();
  expect(manager.authState("docs", resource)).toBe("needs-sign-in");
});

it("still closes the other people's sign-ins when one cannot be saved as the app quits, and logs no token", async () => {
  const people = new PeopleConnections({ dataDir: directory, brokerUrl: () => null, clients: () => undefined, isOwnerLive: () => true });
  const managers = ["a", "b"].map((each) => people.oauth(`p_${each.repeat(22)}`));
  managers.forEach((each, index) => each.adopt("docs", resource, record(`person${index}`)));
  const pending = Promise.allSettled(managers.map((each) => each.accessToken("docs", resource)));
  const save = vi.spyOn(McpOAuthStore.prototype, "clearSpentRefresh").mockImplementationOnce(() => { throw new Error("ENOSPC: no space left on device"); });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { save.mockRestore(); logged.mockRestore(); });

  expect(() => people.dispose()).not.toThrow();
  expect(attempts.map(({ signal }) => signal.aborted)).toEqual([true, true]);
  expect(save.mock.calls.slice(0, 2)).toEqual([["docs", "person0-refresh"], ["docs", "person1-refresh"]]);
  expect(logged).toHaveBeenCalledOnce();
  expect(JSON.stringify(logged.mock.calls)).not.toMatch(/person\d-/);
  await pending;
});
