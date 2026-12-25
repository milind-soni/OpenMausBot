import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api: f.api }));
const { ApiError } = await import("@/state/api");
const apps = await import("./team-apps");

const calls = () => f.api.mock.calls.map(([path, init]) => {
  const { method = "GET", body } = (init ?? {}) as RequestInit;
  return `${method} ${path}${body && body !== "{}" ? ` ${body as string}` : ""}`;
});
/** Answers by "METHOD path"; anything else is an empty answer. */
const answer = (answers: Record<string, unknown>) => f.api.mockImplementation(async (path: string, init?: RequestInit) => {
  const found = answers[`${init?.method ?? "GET"} ${path}`];
  if (found instanceof Error) throw found;
  return found ?? {};
});
const app = (slug: string, connected: boolean, extra = {}) => ({ slug, name: slug, connected, ...extra });
const server = (name: string, connected: boolean, extra = {}) => ({ name, host: null, connected, how: null, offers: "sign-in" as const, ...extra });
beforeEach(() => { f.api.mockReset(); });

describe("what a person sees first", () => {
  it("is a connection that stopped, then one still to make, then the ones that work", () => {
    const list = [app("gmail", true), app("linear", false), server("notes", false, { reconnect: true }), app("slack", false, { accounts: [{ id: "1", alias: null, status: "EXPIRED" }] })];
    expect(apps.byNeed(list).map((each) => ("slug" in each ? each.slug : each.name))).toEqual(["notes", "slack", "linear", "gmail"]);
  });
  it("is an app's name as people write it", () => {
    expect(apps.appName({ slug: "googlecalendar", name: "Googlecalendar" })).toBe("Google Calendar");
    expect(apps.serverLabel("support-inbox")).toBe("Support inbox");
  });
});

it("finds the connections a bot's sentence names, by either spelling, and never one inside another word", () => {
  const mine = { apps: [app("googlecalendar", false, { name: "Googlecalendar" }), app("gmail", false, { name: "Gmail" })], mcp: [server("support-inbox", false), server("mail", false)] };
  const named = (text: string) => apps.namedConnections(mine, text).map((each) => each.name);
  expect(named("Connect your Googlecalendar here: https://x.test")).toEqual(["Googlecalendar"]);
  expect(named("Connect your Google Calendar here")).toEqual(["Googlecalendar"]);
  expect(apps.namedConnections({ apps: [app("googlecalendar", false, { name: "Google Calendar" })], mcp: [] }, "Connect your Googlecalendar here")).toHaveLength(1);
  expect(named("Connect your Gmail here")).toEqual(["Gmail"]);
  expect(named("Connect your support-inbox here")).toEqual(["support-inbox"]);
  expect(named("Connect your accounts here")).toEqual([]);
});

describe("adding an MCP server", () => {
  const added = { name: "notes", url: "https://notes.test/mcp", type: "http" as const };
  it("says whose it is before asking it anything, and leaves a sign-in to each person", async () => {
    answer({ "POST /api/mcp/servers/notes/test": { ok: false, auth: "required" } });
    expect(await apps.addServer({ ...added, headers: {}, scope: "person" })).toBe("sign-in");
    expect(calls()).toEqual([
      'POST /api/mcp/servers {"name":"notes","type":"http","url":"https://notes.test/mcp","headers":{}}',
      'PUT /api/team/connection-scopes {"kind":"mcp","id":"notes","scope":"person"}',
      "POST /api/mcp/servers/notes/test", 'PATCH /api/mcp/servers/notes {"enabled":true}',
    ]);
  });
  it("keeps the team's off until someone signed in", async () => {
    answer({ "POST /api/mcp/servers/notes/test": { ok: false, auth: "required" } });
    expect(await apps.addServer({ ...added, headers: {}, scope: "team" })).toBe("sign-in");
    expect(calls().some((call) => call.startsWith("PATCH"))).toBe(false);
  });
  it("sends an admin's own key as their own, never in the server everyone gets", async () => {
    answer({ "POST /api/mcp/servers/notes/test": { ok: true, tools: [] } });
    expect(await apps.addServer({ ...added, headers: { Authorization: "Bearer mine-12345" }, scope: "person" })).toBe("on");
    expect(calls()[0]).toContain('"headers":{"Authorization":""}');
    expect(calls()).toContain('PUT /api/team/my-connections/mcp/notes/key {"value":"Bearer mine-12345"}');
  });
  it("makes one that asks nobody for anything the team's", async () => {
    answer({ "POST /api/mcp/servers/notes/test": { ok: true, tools: [] } });
    await apps.addServer({ ...added, headers: {}, scope: "person" });
    expect(calls().at(-1)).toBe('PUT /api/team/connection-scopes {"kind":"mcp","id":"notes","scope":"team"}');
  });
  it("asks everyone for a key once an admin found out it needs one", async () => {
    await apps.saveServerKey(added, "person", "mine-12345");
    expect(calls()).toEqual(['PUT /api/mcp/servers/notes {"type":"http","url":"https://notes.test/mcp","headers":{"Authorization":""},"enabled":true}', 'PUT /api/team/my-connections/mcp/notes/key {"value":"mine-12345"}']);
  });
});

describe("signing in", () => {
  it("chooses who an app belongs to first: an admin says so, a member's is added by asking", async () => {
    answer({ "GET /api/team/my-connections": { apps: [], mcp: [] }, "POST /api/team/my-connections/apps/jira/connect": { url: "https://sign.test" } });
    expect(await apps.ownAppSignIn("jira", "admin").begin()).toBe("https://sign.test");
    expect(calls().slice(1)).toEqual(['PUT /api/team/connection-scopes {"kind":"app","id":"jira","scope":"person"}', "POST /api/team/my-connections/apps/jira/connect"]);
    f.api.mockClear();
    await apps.ownAppSignIn("jira", "member").begin();
    expect(calls().at(-1)).toBe('POST /api/team/my-connections/apps/jira/connect {"add":true}');
  });
  it("is done only once an account it did not start with works", async () => {
    const expired = { id: "1", alias: null, status: "EXPIRED" };
    let accounts = [expired];
    f.api.mockImplementation(async (path: string) => (path.endsWith("/connect") ? { url: "https://sign.test" } : { apps: [app("gmail", false, { accounts })], mcp: [] }));
    const target = apps.ownAppSignIn("gmail");
    await target.begin();
    expect(await target.check()).toBe("waiting");
    accounts = [expired, { id: "2", alias: null, status: "ACTIVE" }];
    expect(await target.check()).toBe("connected");
  });
  it("asks for a key when the server offers no sign-in", async () => {
    answer({ "POST /api/team/my-connections/mcp/notes/sign-in": new ApiError("no", 400, { code: "not-oauth" }) });
    await expect(apps.ownServerSignIn("notes").begin()).rejects.toBeInstanceOf(apps.NeedsKey);
  });
  it("turns the team's server on once signed in, and says why it did not work", async () => {
    answer({ "POST /api/mcp/servers/notes/sign-in": { auth: { flowId: "f1", authorizationUrl: "https://sign.test" } }, "GET /api/mcp/servers/notes/sign-in/f1": { auth: { phase: "succeeded" } } });
    const target = apps.teamServerSignIn("notes");
    await target.begin();
    expect(await target.check()).toBe("connected");
    expect(calls().at(-1)).toBe('PATCH /api/mcp/servers/notes {"enabled":true}');
    answer({ "GET /api/mcp/servers/notes/sign-in/f1": { auth: { phase: "failed", message: "Refused." } } });
    expect(await target.check()).toEqual({ failed: "Refused." });
  });
  it("reads a sign-in that stopped waiting without connecting as not finished", async () => {
    answer({ "GET /api/team/my-connections": { apps: [], mcp: [server("notes", false)] } });
    expect(await apps.ownServerSignIn("notes").check()).toEqual({ failed: null });
  });
});
