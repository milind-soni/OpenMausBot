import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Installation } from "./test-harness";

type Json = Record<string, any>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GMAIL = { gmail: "ac_gmail" };
const LIST = "GET /auth_configs";
const ACCOUNTS = "GET /connected_accounts";
const MAKE = "POST /tool_router/session";
const lookUp = (session: string) => `GET /tool_router/session/${session}`;
const toMcp = (session: string) => `POST /tool_router/${session}/mcp`;

let logged: string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-26T12:00:00Z") });
  logged = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((line) => void logged.push(String(line)));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** One data center: every `instance()` is a Worker that has just started, over the same database, cache and Composio. */
async function dataCenter() {
  vi.resetModules();
  const { brokerHarness, fakeEdgeCache } = await import("./test-harness");
  const h = brokerHarness();
  const cache = fakeEdgeCache();
  vi.stubGlobal("caches", { default: cache });
  /** How Composio answers. `list` and `mcp`: the status it refuses the auth-config list or MCP messages with. */
  const project: { authConfigs: Record<string, string>; echoes: boolean; accountCap: number; headers?: Record<string, string>; list?: number; mcp?: number | "lost" } = { authConfigs: {}, echoes: true, accountCap: 10 };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const response = await h.composio.fetchImpl(input, init);
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/auth_configs")) {
      if (project.list) return Response.json({ error: "no list" }, { status: project.list });
      return Response.json({ items: Object.entries(project.authConfigs).map(([slug, id]) => ({ id, toolkit: { slug } })) });
    }
    if (pathname.endsWith("/mcp") && project.mcp) {
      if (project.mcp === "lost") throw new TypeError("connection lost");
      return Response.json({ error: "refused" }, { status: project.mcp });
    }
    if (!response.ok || !/\/tool_router\/session(\/[^/]+)?$/.test(pathname)) return response;
    const session = await response.json() as Json;
    const config = { ...session.config, multi_account: { enable: true, max_accounts_per_toolkit: project.accountCap }, ...(project.echoes ? {} : { auth_configs: undefined }) };
    return Response.json({ ...session, mcp: { ...session.mcp, headers: project.headers }, config }, { status: response.status });
  });

  return {
    h, cache, project,
    /** What Composio was asked since the last time. */
    sent: () => h.composio.calls.splice(0).map(({ method, path }) => `${method} ${path}`),
    keptSessions: () => cache.keys().filter((key) => key.startsWith("https://session.invalid/")),
    row: (owner: Installation) => h.d1.rows<Json>("SELECT * FROM installations WHERE id = ?", owner.id)[0]!,
    /** An installation whose Session was made without the sandbox and, unless `recorded` is false, is recorded so. */
    async installed(session: string, recorded = true) {
      const owner = await h.install();
      h.composio.sessions.set(session, { id: session, user_id: owner.userId, sandbox: false });
      h.d1.db.prepare("UPDATE installations SET session_id = ?, sandbox_off_session_id = ? WHERE id = ?").run(session, recorded ? session : null, owner.id);
      return owner;
    },
    async instance() {
      vi.resetModules();
      const { default: worker } = await import("./index");
      const request = async (owner: Installation, path: string, init: RequestInit = {}, headers: Record<string, string> = {}) => {
        const response = await worker.fetch(new Request(`https://broker.test${path}`, { ...init, headers: { authorization: `Bearer ${owner.token}`, ...headers } }), h.env as never, h.ctx as never);
        await Promise.all(h.background.splice(0));
        return response;
      };
      return {
        request,
        connected: (owner: Installation) => request(owner, "/v1/connectors/connected"),
        mcp: (owner: Installation, name = "GMAIL_SEND_EMAIL", headers = {}) => request(owner, "/v1/mcp", {
          method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
        }, headers),
      };
    },
  };
}
type DataCenter = Awaited<ReturnType<typeof dataCenter>>;

/** The Composio user an MCP call acted as. */
async function actedAs(response: Response) {
  expect(response.status).toBe(200);
  return JSON.parse((await response.json() as Json).result.content[0].text).user as string;
}

describe("requests to Composio for an installation that has a Session", () => {
  it.each<[string, number, (dc: DataCenter, me: Installation) => Promise<unknown>]>([
    ["a first request", 3, async (dc, me) => (await dc.instance()).mcp(me)],
    ["a second request, on another instance", 1, async (dc, me) => {
      await (await dc.instance()).mcp(me);
      dc.sent();
      await (await dc.instance()).mcp(me);
    }],
    ["three requests, on three instances", 5, async (dc, me) => {
      for (let n = 0; n < 3; n += 1) await (await dc.instance()).mcp(me);
    }],
    ["a 429 and a normal request, on one instance", 2, async (dc, me) => {
      const one = await dc.instance();
      await one.mcp(me);
      dc.sent();
      dc.h.composio.fail(429, (call) => call.path.endsWith("/mcp"));
      expect((await one.mcp(me)).status).toBe(429);
      expect((await one.mcp(me)).status).toBe(200);
    }],
    ["a 429 and a normal request, on two more instances", 2, async (dc, me) => {
      await (await dc.instance()).mcp(me);
      dc.sent();
      dc.h.composio.fail(429, (call) => call.path.endsWith("/mcp"));
      expect((await (await dc.instance()).mcp(me)).status).toBe(429);
      expect((await (await dc.instance()).mcp(me)).status).toBe(200);
    }],
    ["a refused read of the connected apps and its two retries, on one instance", 6, async (dc, me) => {
      const one = await dc.instance();
      await one.connected(me);
      dc.sent();
      for (let n = 0; n < 3; n += 1) {
        dc.h.composio.fail(429, (call) => call.path.endsWith("/toolkits"));
        expect((await one.connected(me)).status).toBe(503);
      }
    }],
    ["a refused read of the connected apps and its two retries, on three more instances", 6, async (dc, me) => {
      await (await dc.instance()).connected(me);
      dc.sent();
      for (let n = 0; n < 3; n += 1) {
        dc.h.composio.fail(429, (call) => call.path.endsWith("/toolkits"));
        expect((await (await dc.instance()).connected(me)).status).toBe(503);
      }
    }],
    ["three requests on three instances when Composio leaves out the auth configs of its Sessions", 7, async (dc, me) => {
      Object.assign(dc.project, { authConfigs: GMAIL, echoes: false });
      for (let n = 0; n < 3; n += 1) await (await dc.instance()).mcp(me);
      expect.soft(dc.h.composio.sessions.size - 1, "Sessions made").toBe(1);
    }],
    ["three requests on three instances when the list of auth configs has never been read", 5, async (dc, me) => {
      dc.project.list = 503;
      for (let n = 0; n < 3; n += 1) expect((await (await dc.instance()).mcp(me)).status).toBe(200);
    }],
    ["three requests on three instances when the list of auth configs can no longer be read", 4, async (dc, me) => {
      await (await dc.instance()).mcp(me);
      dc.sent();
      dc.project.list = 503;
      pass(11 * MINUTE);
      for (let n = 0; n < 3; n += 1) expect((await (await dc.instance()).mcp(me)).status).toBe(200);
    }],
  ])("%s: %i", async (_what, requests, run) => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    await run(dc, me);
    expect(dc.sent()).toHaveLength(requests);
  });
});

describe("a Session kept in the data center", () => {
  const PROJECT_KEY = "ak_test";
  const value = (owner: Installation, session: string) => ({ sessionId: session, userId: owner.userId, url: `https://backend.composio.dev/tool_router/${session}/mcp`, maxAccounts: 10, authConfigs: {} });
  /** An entry as only the holder of the project's key could write it, computed apart from the Worker's own code. */
  const signed = (url: string, at: number, kept: unknown) => {
    const entry = JSON.stringify({ at, value: kept });
    return createHmac("sha256", PROJECT_KEY).update(`${url}\n${entry}`).digest("base64url") + entry;
  };

  it.each<[string, boolean, (own: { url: string; me: Installation; them: Installation; theirs: string }) => string]>([
    ["its own entry", true, ({ url, me }) => signed(url, Date.now(), value(me, "trs_mine"))],
    ["another installation's entry", false, ({ theirs }) => theirs],
    ["another installation's Session, signed", false, ({ url, them }) => signed(url, Date.now(), value(them, "trs_theirs"))],
    ["its Session with another user, signed", false, ({ url, them }) => signed(url, Date.now(), value(them, "trs_mine"))],
    ["another Session of its user, signed", false, ({ url, me }) => signed(url, Date.now(), value(me, "trs_theirs"))],
    ["an address that is not Composio's, signed", false, ({ url, me }) => signed(url, Date.now(), { ...value(me, "trs_mine"), url: "https://composio.dev.example/mcp" })],
    ["an address without TLS, signed", false, ({ url, me }) => signed(url, Date.now(), { ...value(me, "trs_mine"), url: "http://backend.composio.dev/mcp" })],
    ["an entry from an hour ago, signed", false, ({ url, me }) => signed(url, Date.now() - HOUR, value(me, "trs_mine"))],
    ["an entry from later, signed", false, ({ url, me }) => signed(url, Date.now() + 1, value(me, "trs_mine"))],
    ["an entry of another shape, signed", false, ({ url, me }) => signed(url, Date.now(), { ...value(me, "trs_mine"), authConfigs: ["gmail"] })],
    ["its own entry, not signed", false, ({ url, me }) => signed(url, Date.now(), value(me, "trs_mine")).slice(43)],
    ["something else", false, () => "<html>"],
  ])("is used only as this Worker wrote it for this installation: %s", async (_what, used, planted) => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    const them = await dc.installed("trs_theirs");
    const first = await dc.instance();
    await first.mcp(me);
    await first.mcp(them);
    const [url, theirUrl] = dc.keptSessions() as [string, string];
    const theirs = await (await dc.cache.match(theirUrl))!.text();
    await dc.cache.put(url, new Response(planted({ url, me, them, theirs }), { headers: { "cache-control": "public, max-age=3600" } }));
    dc.sent();

    expect(await actedAs(await (await dc.instance()).mcp(me))).toBe(me.userId);
    expect(dc.sent()).toEqual([...(used ? [] : [lookUp("trs_mine")]), toMcp("trs_mine")]);
  });

  it("follows the row to another user, also when the row changes while the request is under way", async () => {
    const dc = await dataCenter();
    const desktop = await dc.installed("trs_desktop");
    const cloud = await dc.installed("trs_cloud");
    const holder = await dc.instance();
    expect(await actedAs(await holder.mcp(cloud))).toBe(cloud.userId);
    const [old] = dc.keptSessions();
    const share = await holder.request(desktop, "/v1/installation/share", { method: "POST", body: JSON.stringify({ for: cloud.id }) });
    const { code } = await share.json() as Json;
    const elsewhere = await dc.instance();
    const { limit } = dc.h.env.SESSION_LIMITER;
    dc.h.env.SESSION_LIMITER.limit = async () => {
      dc.h.env.SESSION_LIMITER.limit = limit;
      expect((await elsewhere.request(cloud, "/v1/installation/adopt", { method: "POST", body: JSON.stringify({ code }) })).status).toBe(200);
      return { success: true };
    };

    expect(await actedAs(await holder.mcp(cloud))).toBe(desktop.userId);
    expect(dc.keptSessions()).not.toContain(old);
    dc.h.d1.db.prepare("UPDATE installations SET session_id = 'trs_cloud', sandbox_off_session_id = 'trs_cloud' WHERE id = ?").run(cloud.id);
    for (const one of [holder, elsewhere, await dc.instance()]) expect(await actedAs(await one.mcp(cloud))).toBe(desktop.userId);
  });

  it("is of no use to an installation that is disabled or erased", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    const one = await dc.instance();
    await one.mcp(me);
    const [url] = dc.keptSessions();
    const kept = (await dc.cache.match(url!))!;
    dc.h.d1.db.prepare("UPDATE installations SET disabled_at = 1 WHERE id = ?").run(me.id);
    dc.sent();
    expect([(await one.mcp(me)).status, (await (await dc.instance()).connected(me)).status]).toEqual([401, 401]);
    expect(dc.sent()).toEqual([]);

    dc.h.d1.db.prepare("UPDATE installations SET disabled_at = NULL WHERE id = ?").run(me.id);
    expect((await one.request(me, "/v1/installation", { method: "DELETE" })).status).toBe(200);
    expect(dc.keptSessions()).toEqual([]);
    await dc.cache.put(url!, kept);
    dc.sent();
    expect([(await one.mcp(me)).status, (await (await dc.instance()).connected(me)).status]).toEqual([401, 401]);
    expect(dc.sent()).toEqual([]);
  });

  it("does not let a call to the apps' sandbox through", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    await (await dc.instance()).mcp(me);
    dc.sent();
    const answer = await (await (await dc.instance()).mcp(me, "COMPOSIO_REMOTE_WORKBENCH")).json() as Json;
    expect(answer.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("is not available") }] });
    expect(dc.sent()).toEqual([]);
  });

  it("is not one that may have the sandbox: every instance goes on trying to replace that", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_old", false);
    for (let n = 0; n < 2; n += 1) {
      dc.h.composio.fail(500, (call) => call.method === "POST" && call.path === "/tool_router/session");
      dc.sent();
      expect((await (await dc.instance()).mcp(me)).status).toBe(200);
      expect(dc.sent()).toEqual([...(n ? [] : [LIST]), lookUp("trs_old"), MAKE, toMcp("trs_old")]);
      expect(dc.keptSessions()).toEqual([]);
    }
    await (await dc.instance()).mcp(me);
    expect(dc.row(me).session_id).not.toBe("trs_old");
    expect(dc.keptSessions()).toHaveLength(1);
  });

  it("is not one whose address wants headers of its own, which can be secret; the project key is no such header", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    dc.project.headers = { "x-session-secret": "hush" };
    for (let n = 0; n < 2; n += 1) await (await dc.instance()).mcp(me);
    expect(dc.sent()).toEqual([LIST, lookUp("trs_mine"), toMcp("trs_mine"), lookUp("trs_mine"), toMcp("trs_mine")]);
    expect(dc.keptSessions()).toEqual([]);

    dc.project.headers = { "X-API-Key": "ak_other" };
    for (let n = 0; n < 2; n += 1) expect((await (await dc.instance()).mcp(me)).status).toBe(200);
    expect(dc.sent()).toEqual([lookUp("trs_mine"), toMcp("trs_mine"), toMcp("trs_mine")]);
    expect(await (await dc.cache.match(dc.keptSessions()[0]!))!.text()).not.toMatch(/hush|ak_/);
  });

  it("puts nothing that identifies anyone in a cache address or a log line, and no secret in the cache", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    dc.project.authConfigs = GMAIL;
    const { put } = dc.cache;
    logged.length = 0;
    await (await dc.instance()).mcp(me);
    pass(11 * MINUTE);
    dc.project.list = 503;
    dc.cache.put = async () => { throw new Error(`cache down for ${me.userId}`); };
    await (await dc.instance()).connected(me);
    dc.cache.put = put;
    const ids = [me.id, me.userId, me.token, "omb_", "trs_", "ac_", "ak_", "composio.dev", "gmail"];
    expect(dc.cache.keys().map((key) => new URL(key).host).sort()).toEqual(["auth-configs.invalid", "session.invalid"]);
    expect(logged.length).toBeGreaterThan(1);
    for (const text of [...dc.cache.keys(), ...logged]) for (const id of ids) expect(text).not.toContain(id);
    for (const key of dc.cache.keys()) expect(await (await dc.cache.match(key))!.text()).not.toMatch(new RegExp(`${me.token}|${me.id}|ak_`));
  });

  it("serves for an hour after Composio confirmed it, and no copy of it serves longer", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    await (await dc.instance()).mcp(me);
    const costs = async (one: Awaited<ReturnType<DataCenter["instance"]>>) => {
      dc.sent();
      await one.mcp(me);
      return dc.sent().filter((request) => request !== LIST);
    };
    pass(58 * MINUTE);
    const late = await dc.instance();
    expect(await costs(late)).toEqual([toMcp("trs_mine")]);
    pass(2 * MINUTE - 1);
    expect(await costs(await dc.instance())).toEqual([toMcp("trs_mine")]);
    pass(1);
    expect(await costs(late)).toEqual([lookUp("trs_mine"), toMcp("trs_mine")]);
    pass(6 * MINUTE);
    expect(await costs(late)).toEqual([toMcp("trs_mine")]);
  });

  it("is replaced once the project's auth configs change, also for a bot at work", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    await (await dc.instance()).mcp(me);
    pass(8 * MINUTE);
    const holder = await dc.instance();
    await holder.mcp(me);
    dc.project.authConfigs = GMAIL;
    pass(2 * MINUTE);
    dc.sent();
    await holder.mcp(me);
    const made = dc.row(me).session_id;
    expect(dc.sent()).toEqual([LIST, lookUp("trs_mine"), ACCOUNTS, MAKE, toMcp(made)]);
    await (await dc.instance()).mcp(me);
    expect(dc.sent()).toEqual([toMcp(made)]);
  });

  it("serves for its hour without the auth configs it names, and no account is judged by it", async () => {
    const dc = await dataCenter();
    dc.project.authConfigs = GMAIL;
    const me = await dc.installed("trs_mine");
    dc.h.composio.sessions.get("trs_mine")!.auth_configs = GMAIL;
    await (await dc.instance()).mcp(me);
    const [url] = dc.keptSessions();
    await dc.cache.put(url!, new Response(signed(url!, Date.now(), { ...value(me, "trs_mine"), authConfigs: GMAIL }), { headers: { "cache-control": "public, max-age=3600" } }));
    const gmail = dc.h.account(me, "gmail", "ACTIVE", { auth_config: { id: "ac_older" }, alias: "home" });
    dc.sent();

    const one = await dc.instance();
    expect(await (await one.connected(me)).json()).toMatchObject({ complete: true, services: { gmail: { connected: true, accounts: [{ id: gmail, status: "ACTIVE" }] } } });
    expect((await one.request(me, "/v1/connectors/gmail/authorize", { method: "POST", body: JSON.stringify({ alias: "work" }) })).status).toBe(200);
    expect(dc.sent()).toEqual(["GET /tool_router/session/trs_mine/toolkits", ACCOUNTS, ACCOUNTS, "POST /tool_router/session/trs_mine/link"]);

    pass(HOUR);
    await one.mcp(me);
    expect(dc.h.composio.sessions.get(dc.row(me).session_id)!.auth_configs).toEqual({ gmail: "ac_older" });
  });

  it("still has a lower account cap raised before the next sign-in link", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    dc.project.accountCap = 5;
    await (await dc.instance()).mcp(me);
    dc.sent();
    expect((await (await dc.instance()).request(me, "/v1/connectors/gmail/authorize", { method: "POST" })).status).toBe(200);
    expect(dc.sent()).toEqual([ACCOUNTS, "PATCH /tool_router/session/trs_mine", "POST /tool_router/session/trs_mine/link"]);
  });

  it.each([429, 408])("is still good after a %i", async (status) => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    const one = await dc.instance();
    await one.mcp(me);
    pass(6 * MINUTE);
    dc.project.mcp = status;
    expect((await one.mcp(me)).status).toBe(status);
    dc.project.mcp = undefined;
    dc.sent();
    await one.mcp(me);
    await (await dc.instance()).mcp(me);
    expect(dc.sent()).toEqual([toMcp("trs_mine"), toMcp("trs_mine")]);
  });

  it.each([["a 500", 500], ["a 503", 503], ["a lost connection", "lost"]] as const)("is looked up again after %s, once in five minutes", async (_what, trouble) => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    const one = await dc.instance();
    await one.mcp(me);
    dc.project.mcp = trouble;
    dc.sent();
    for (let n = 0; n < 3; n += 1) await one.mcp(me);
    expect(dc.sent()).toEqual([toMcp("trs_mine"), toMcp("trs_mine"), toMcp("trs_mine")]);
    pass(5 * MINUTE);
    for (let n = 0; n < 3; n += 1) await one.mcp(me);
    expect(dc.sent()).toEqual([toMcp("trs_mine"), lookUp("trs_mine"), toMcp("trs_mine"), toMcp("trs_mine")]);
  });

  it("is looked up again, by every instance, after any other refusal", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    const one = await dc.instance();
    await one.mcp(me);
    dc.project.mcp = 401;
    await one.mcp(me);
    dc.project.mcp = undefined;
    dc.sent();
    await (await dc.instance()).mcp(me);
    expect(dc.sent()).toEqual([lookUp("trs_mine"), toMcp("trs_mine")]);
  });

  it("is replaced when Composio dropped it, and the message sent once more", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    await (await dc.instance()).mcp(me);
    dc.h.composio.sessions.delete("trs_mine");
    dc.sent();
    // The client of an MCP session starts it anew itself, so its 404 is passed on.
    expect((await (await dc.instance()).mcp(me, undefined, { "mcp-session-id": "mcp-1" })).status).toBe(404);
    expect(dc.sent()).toEqual([toMcp("trs_mine")]);
    expect(dc.keptSessions()).toEqual([]);

    dc.h.composio.sessions.set("trs_mine", { id: "trs_mine", user_id: me.userId, sandbox: false });
    await (await dc.instance()).mcp(me);
    dc.h.composio.sessions.delete("trs_mine");
    dc.sent();
    expect(await actedAs(await (await dc.instance()).mcp(me))).toBe(me.userId);
    const made = dc.row(me).session_id;
    expect(dc.sent()).toEqual([toMcp("trs_mine"), lookUp("trs_mine"), MAKE, toMcp(made)]);
    await (await dc.instance()).mcp(me);
    expect(dc.sent()).toEqual([toMcp(made)]);
  });

  it("is only a shortcut: a cache that is absent, broken or slow leaves every instance to ask Composio itself", async () => {
    const dc = await dataCenter();
    const me = await dc.installed("trs_mine");
    const broken = async () => { throw new Error("cache down"); };
    for (const cache of [undefined, { default: { match: broken, put: broken, delete: broken } }, { default: { match: () => new Promise(() => {}), put: async () => {}, delete: () => new Promise(() => {}) } }]) {
      vi.stubGlobal("caches", cache);
      const one = await dc.instance();
      expect((await one.mcp(me)).status).toBe(200);
      expect((await one.mcp(me)).status).toBe(200);
      expect(dc.sent()).toEqual([LIST, lookUp("trs_mine"), toMcp("trs_mine"), toMcp("trs_mine")]);
    }
  });
});

describe("the project's auth configs, kept in the data center", () => {
  it("are asked for once a minute while Composio refuses the list, and the last good one is used for up to a day", async () => {
    const dc = await dataCenter();
    dc.project.authConfigs = GMAIL;
    await (await dc.instance()).mcp(await dc.h.install());
    dc.project.list = 429;
    pass(10 * MINUTE);
    dc.sent();
    const lists: number[] = [];
    for (let n = 0; n < 4; n += 1) {
      const one = await dc.instance();
      for (let m = 0; m < 2; m += 1) await one.mcp(await dc.h.install());
      lists.push(dc.sent().filter((request) => request === LIST).length);
      pass(MINUTE / 2);
    }
    expect(lists).toEqual([1, 0, 1, 0]);

    const made = async () => {
      const someone = await dc.h.install();
      dc.h.composio.calls.length = 0;
      const { status } = await (await dc.instance()).mcp(someone);
      return [status, dc.h.composio.calls.find((call) => call.method === "POST" && call.path === "/tool_router/session")?.body?.auth_configs];
    };
    vi.setSystemTime(new Date("2026-12-27T11:59:59.999Z"));
    expect(await made()).toEqual([200, GMAIL]);
    pass(1);
    expect(await made()).toEqual([503, undefined]);
  });

  it("are remembered by the instance that read them when the cache lost them, and a checked Session does without", async () => {
    const dc = await dataCenter();
    dc.project.authConfigs = GMAIL;
    const me = await dc.h.install();
    const reader = await dc.instance();
    await reader.mcp(me);
    const made = dc.row(me).session_id;
    for (const key of dc.cache.keys()) if (!dc.keptSessions().includes(key)) await dc.cache.delete(key);
    dc.project.list = 503;
    pass(11 * MINUTE);
    dc.sent();
    await (await dc.instance()).mcp(me);
    expect(dc.sent()).toEqual([LIST, toMcp(made)]);

    await reader.mcp(await dc.h.install());
    expect(dc.h.composio.calls.find((call) => call.method === "POST")).toMatchObject({ path: "/tool_router/session", body: { auth_configs: GMAIL } });
  });

  it.each([429, 500, 503])("have Sessions wait to be made until the list was read once (%i)", async (status) => {
    const dc = await dataCenter();
    const settled = await dc.installed("trs_mine");
    const old = await dc.installed("trs_old", false);
    const newcomer = await dc.h.install();
    Object.assign(dc.project, { authConfigs: GMAIL, list: status });
    const one = await dc.instance();
    for (const owner of [settled, old]) expect(await actedAs(await one.mcp(owner))).toBe(owner.userId);
    for (const instance of [one, await dc.instance()]) {
      const refused = await instance.mcp(newcomer);
      expect([refused.status, await refused.json()]).toEqual([503, { error: expect.stringContaining("Try again in a few minutes") }]);
    }
    expect(dc.sent()).toEqual([LIST, lookUp("trs_mine"), toMcp("trs_mine"), lookUp("trs_old"), toMcp("trs_old")]);
    expect([settled, old, newcomer].map((owner) => dc.row(owner).session_id)).toEqual(["trs_mine", "trs_old", null]);

    dc.project.list = undefined;
    pass(MINUTE);
    for (const owner of [newcomer, old]) await one.mcp(owner);
    expect(dc.h.composio.calls.filter((call) => call.body?.user_id).map((call) => call.body)).toEqual([expect.objectContaining({ auth_configs: GMAIL }), expect.objectContaining({ auth_configs: GMAIL })]);
    expect(dc.sent()).toEqual([LIST, ACCOUNTS, MAKE, toMcp(dc.row(newcomer).session_id), lookUp("trs_old"), ACCOUNTS, MAKE, toMcp(dc.row(old).session_id)]);
  });

  it("count as none for a project key that may not read them", async () => {
    const dc = await dataCenter();
    dc.project.list = 403;
    for (let n = 0; n < 2; n += 1) {
      const newcomer = await dc.h.install();
      expect((await (await dc.instance()).mcp(newcomer)).status).toBe(200);
      expect(dc.sent()).toEqual([...(n ? [] : [LIST]), MAKE, toMcp(dc.row(newcomer).session_id)]);
    }
  });
});
