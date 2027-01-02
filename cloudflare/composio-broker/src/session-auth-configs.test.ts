import { afterEach, describe, expect, it, vi } from "vitest";

import type { FakeAccount, FakeCall, Installation } from "./test-harness";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Gmail's sign-in app of Composio, and the project's own one. */
const MANAGED = "ac_managed";
const OWN = "ac_own";
const ACCOUNTS = "GET /connected_accounts";
/** The list of accounts that decides what a Session names, of someone whose project has sign-in apps of its own for these two. */
const DECIDING = /toolkit_slugs=gmail%2Czoho_crm/;
const MAKE = "POST /tool_router/session";

interface Service { connected: boolean; status: string; accounts: Array<{ id: string; status: string }> }
const listing = (call: FakeCall) => call.method === "GET" && call.path === "/connected_accounts";
const making = (call: FakeCall) => call.method === "POST" && call.path === "/tool_router/session";

/** One person in one data center. */
async function fixture() {
  vi.resetModules();
  const { brokerHarness, fakeEdgeCache } = await import("./test-harness");
  const h = brokerHarness();
  const { composio } = h;
  vi.stubGlobal("fetch", composio.fetchImpl);
  vi.stubGlobal("caches", { default: fakeEdgeCache() });
  const replaced: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line) => {
    const { message, why } = JSON.parse(String(line)) as { message: string; why?: string[] };
    if (message === "Session replaced") replaced.push(why!.join());
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const me = await h.install();
  let { default: worker } = await import("./index");

  const ask = async <T>(path: string, init: { method?: string; body?: unknown; as?: Installation } = {}) => {
    const response = await worker.fetch(new Request(`https://broker.test${path}`, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${(init.as ?? me).token}` },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }), h.env as never, h.ctx as never);
    await Promise.all(h.background.splice(0));
    return { status: response.status, body: await response.json() as T };
  };
  const sessionOf = (owner = me) => h.d1.rows<{ session_id: string }>("SELECT session_id FROM installations WHERE id = ?", owner.id)[0]!.session_id;
  return {
    h, me, ask, replaced,
    later: (ms: number) => { now += ms; },
    /** The next request goes to an instance of the Worker that has just started. */
    async otherInstance() {
      vi.resetModules();
      ({ default: worker } = await import("./index"));
    },
    /** The project gets a sign-in app of its own. */
    ownApp: (app = "gmail", id = OWN) => composio.authConfigs.push({ id, toolkit: { slug: app } }),
    signedIn(under: string | undefined, more: Partial<FakeAccount> = {}, app = "gmail") {
      return h.account(me, app, more.status, { auth_config: under ? { id: under } : undefined, ...more });
    },
    /** The project's sign-in app is deleted, and Composio still lists the accounts made under it. */
    deletedApp(id: string) {
      for (let n = 0; n < 9; n += 1) composio.fail(404, (call) => making(call) && Object.values(call.body!.auth_configs ?? {}).includes(id));
    },
    account: (id: string) => composio.accounts.find((account) => account.id === id)!,
    /** The Session the person has from before, made without the sandbox unless `recorded` is false. */
    sessionFromBefore(auth_configs: Record<string, string> | undefined, recorded = true) {
      composio.sessions.set("trs_before", { id: "trs_before", user_id: me.userId, sandbox: false, auth_configs });
      h.d1.db.prepare("UPDATE installations SET session_id = 'trs_before', sandbox_off_session_id = ? WHERE id = ?").run(recorded ? "trs_before" : null, me.id);
    },
    sessionOf,
    names: (owner = me) => composio.sessions.get(sessionOf(owner))!.auth_configs,
    made: () => composio.calls.filter(making).length,
    sent: () => composio.calls.splice(0).map(({ method, path }) => `${method} ${path.replace(/trs_\w+/, "<session>")}`),
    /** The accounts a bot's call reaches. */
    async reached(owner = me) {
      const { status, body } = await ask<{ result: { content: Array<{ text: string }> } }>("/v1/mcp", {
        method: "POST", as: owner, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "GMAIL_FETCH_EMAILS", arguments: {} } },
      });
      expect(status).toBe(200);
      return (JSON.parse(body.result.content[0]!.text) as { accounts: string[] }).accounts;
    },
    /** What both status answers say of an app. They have to agree. */
    async says(app = "gmail", owner = me) {
      const [all, one] = [
        await ask<{ services: Record<string, Service> }>("/v1/connectors/connected?usable=1", { as: owner }),
        await ask<{ services: Record<string, Service> }>(`/v1/connectors?services=${app}&usable=1`, { as: owner }),
      ];
      const { connected, status, accounts } = all.body.services[app]!;
      expect(one.body.services[app]).toMatchObject({ connected, status, accounts });
      return { connected, accounts: Object.fromEntries(accounts.map((account) => [account.id, account.status])) };
    },
    /** As the person does from a card: asks for a link, and signs in on it. */
    async signIn(app = "gmail", alias?: string) {
      const { status } = await ask(`/v1/connectors/${app}/authorize?usable=1`, { method: "POST", body: alias ? { alias } : undefined });
      expect(status).toBe(200);
      const link = composio.calls.findLast((call) => call.path.endsWith("/link"))!;
      const under = composio.sessions.get(link.path.split("/")[3]!)!.auth_configs?.[app] ?? MANAGED;
      return h.account(me, app, "ACTIVE", { auth_config: { id: under }, alias: link.body!.alias as string | undefined });
    },
  };
}

describe("someone who signed in before the project had a sign-in app of its own", () => {
  it("keeps the app working when it gets one, on a Session replaced once", async () => {
    const t = await fixture();
    const gmail = t.signedIn(MANAGED);
    expect(await t.reached()).toEqual([gmail]);
    t.ownApp();
    t.later(11 * MINUTE);
    for (let n = 0; n < 3; n += 1) expect(await t.reached()).toEqual([gmail]);
    expect(await t.says()).toEqual({ connected: true, accounts: { [gmail]: "ACTIVE" } });
    expect(t.names()).toEqual({ gmail: MANAGED });
    expect(t.replaced).toEqual(["none_yet", "auth_config_absent"]);
  });

  it("keeps the app working, without a wait, while the accounts can't be listed", async () => {
    const t = await fixture(), { fetchImpl } = t.h.composio;
    t.ownApp();
    const gmail = t.signedIn(MANAGED);
    expect(await t.reached()).toEqual([gmail]);
    t.later(HOUR);
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => (String(input).includes("/connected_accounts?") ? new Promise(() => {}) : fetchImpl(input, init)));
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const answer = t.reached();
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    expect(await answer).toEqual([gmail]);
    expect(t.names()).toEqual({ gmail: MANAGED });
  });

  it("gets an app back that a Session naming the project's sign-in app had lost", async () => {
    const t = await fixture();
    t.ownApp();
    t.sessionFromBefore({ gmail: OWN });
    const gmail = t.signedIn(MANAGED);
    expect(await t.reached()).toEqual([gmail]);
    expect(t.replaced).toEqual(["auth_config_differs"]);
  });

  it("reaches the account they signed in to again from their other computer too, at once", async () => {
    const t = await fixture(), cloud = await t.h.install();
    t.h.d1.db.prepare("UPDATE installations SET shared_user_id = ? WHERE id = ?").run(t.me.userId, cloud.id);
    const old = t.signedIn(MANAGED);
    t.ownApp();
    expect([await t.reached(), await t.reached(cloud)]).toEqual([[old], [old]]);
    t.account(old).status = "EXPIRED";
    t.later(MINUTE);
    const again = await t.signIn("gmail", "again");
    expect(t.names()).toEqual({ gmail: OWN });
    expect([await t.reached(), await t.reached(cloud)]).toEqual([[again], [again]]);
  });

  it("gets the app back on this computer though the other one cannot be told, which finds out within the hour", async () => {
    const t = await fixture(), cloud = await t.h.install();
    t.ownApp();
    t.sessionFromBefore({ gmail: OWN });
    t.h.composio.sessions.set("trs_cloud", { id: "trs_cloud", user_id: t.me.userId, sandbox: false, auth_configs: { gmail: OWN } });
    t.h.d1.db.prepare("UPDATE installations SET shared_user_id = ?, session_id = 'trs_cloud', sandbox_off_session_id = 'trs_cloud' WHERE id = ?").run(t.me.userId, cloud.id);
    t.h.d1.db.exec("CREATE TRIGGER busy BEFORE UPDATE ON installations WHEN NEW.session_id IS NULL BEGIN SELECT RAISE(ABORT, 'busy'); END");
    expect([await t.reached(), await t.reached(cloud)]).toEqual([[], []]);
    const gmail = t.signedIn(MANAGED);
    t.later(HOUR);
    expect(await t.reached()).toEqual([gmail]);
    expect(t.sessionOf(cloud)).toBe("trs_cloud");
    expect(await t.reached(cloud)).toEqual([gmail]);
  });

  it("adds a second account beside the first, where both work", async () => {
    const t = await fixture();
    t.ownApp();
    const first = t.signedIn(MANAGED, { alias: "home" });
    await t.reached();
    const second = await t.signIn("gmail", "work");
    expect(await t.reached()).toEqual([first, second]);
    expect(await t.says()).toEqual({ connected: true, accounts: { [first]: "ACTIVE", [second]: "ACTIVE" } });
    expect(t.made()).toBe(1);
  });

  it("moves to the project's sign-in app with the next sign-in once the old one ran out", async () => {
    const t = await fixture();
    t.ownApp();
    const old = t.signedIn(MANAGED);
    await t.reached();
    expect(t.names()).toEqual({ gmail: MANAGED });
    t.account(old).status = "EXPIRED";
    expect(await t.says()).toEqual({ connected: false, accounts: { [old]: "EXPIRED" } });
    expect(await t.reached()).toEqual([]);
    expect(t.made()).toBe(1);

    const fresh = await t.signIn();
    expect(t.account(fresh).auth_config).toEqual({ id: OWN });
    expect(await t.reached()).toEqual([fresh]);
    expect(await t.says()).toEqual({ connected: true, accounts: { [old]: "EXPIRED", [fresh]: "ACTIVE" } });
    t.later(HOUR);
    expect(await t.reached()).toEqual([fresh]);
    expect(t.replaced).toEqual(["none_yet", "auth_config_differs"]);
  });

  it("reconnects on one computer, and the other one they share their apps with follows", async () => {
    const t = await fixture();
    t.ownApp();
    const old = t.signedIn(MANAGED);
    const cloud = await t.h.install();
    const { body: { code } } = await t.ask<{ code: string }>("/v1/installation/share", { method: "POST", body: { for: cloud.id } });
    expect((await t.ask("/v1/installation/adopt", { method: "POST", body: { code }, as: cloud })).status).toBe(200);
    expect([await t.reached(), await t.reached(cloud)]).toEqual([[old], [old]]);
    t.account(old).status = "EXPIRED";
    const fresh = await t.signIn();

    expect(await t.says("gmail", cloud)).toMatchObject({ connected: true, accounts: { [fresh]: "ACTIVE" } });
    expect(await t.reached(cloud)).toEqual([fresh]);
    expect(t.names(cloud)).toEqual({ gmail: OWN });
  });
});

describe("an account the Session cannot use", () => {
  it("is offered to be connected again when another one works under the project's sign-in app", async () => {
    const t = await fixture();
    t.ownApp();
    const old = t.signedIn(MANAGED, { updated_at: "2026-12-30T00:00:00Z" });
    const fresh = t.signedIn(OWN, { updated_at: "2026-12-01T00:00:00Z" });
    expect(await t.reached()).toEqual([fresh]);
    for (let n = 0; n < 2; n += 1) {
      expect(await t.says()).toEqual({ connected: true, accounts: { [old]: "INACTIVE", [fresh]: "ACTIVE" } });
      await t.otherInstance();
    }
  });

  it("keeps Composio's own status for an older app, which does not ask for more and would not move its automations", async () => {
    const t = await fixture();
    t.ownApp();
    const old = t.signedIn(MANAGED), fresh = t.signedIn(OWN);
    expect(await t.reached()).toEqual([fresh]);
    for (const path of ["/v1/connectors/connected", "/v1/connectors?services=gmail"]) {
      const { body } = await t.ask<{ services: Record<string, Service> }>(path);
      expect(Object.fromEntries(body.services.gmail!.accounts.map(({ id, status }) => [id, status]))).toEqual({ [old]: "ACTIVE", [fresh]: "ACTIVE" });
    }
  });

  it.each<[string, string, Partial<FakeAccount>]>([
    ["it is switched off", "gmail", { is_disabled: true }],
    ["its sign-in app is switched off", "gmail", { auth_config: { id: MANAGED, is_disabled: true } }],
    ["it is switched off and the project has no sign-in app of its own for it", "github", { is_disabled: true }],
  ])("is offered to be connected again when %s, and that works (%s)", async (_what, app, more) => {
    const t = await fixture();
    t.ownApp();
    const off = t.signedIn(MANAGED, more, app);
    expect(await t.reached()).toEqual([]);
    expect(await t.says(app)).toEqual({ connected: false, accounts: { [off]: "INACTIVE" } });
    expect(t.names()).toEqual({ gmail: OWN });
    const fresh = await t.signIn(app);
    expect(await t.reached()).toEqual([fresh]);
    expect(await t.says(app)).toMatchObject({ connected: true });
  });

  it("keeps an app whose sign-in app is switched off while there is no other one to sign in to it with", async () => {
    const t = await fixture();
    t.ownApp("github");
    const gmail = t.signedIn(MANAGED, { auth_config: { id: MANAGED, is_disabled: true } });
    expect(await t.reached()).toEqual([gmail]);
    expect(await t.says()).toEqual({ connected: true, accounts: { [gmail]: "ACTIVE" } });
  });

  it("is offered to be connected again although the Session's own list still shows it", async () => {
    const t = await fixture();
    t.ownApp();
    const gmail = t.signedIn(OWN, { is_disabled: true });
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => input.includes("/toolkits?")
      ? Response.json({ items: [{ slug: "gmail", connected_account: { id: gmail, status: "ACTIVE" } }] })
      : t.h.composio.fetchImpl(input, init));
    expect(await t.says()).toEqual({ connected: false, accounts: { [gmail]: "INACTIVE" } });
  });

  it.each([
    { app: "gmail", query: "", and: "other Google apps stay signed in" },
    { app: "github", query: "revoke_on_delete=true", and: "its permission is withdrawn" },
  ])("gives its label up to the sign-in that replaces it, and $and", async ({ app, query }) => {
    const t = await fixture();
    t.ownApp(app);
    const old = t.signedIn(MANAGED, { alias: "work" }, app);
    t.signedIn(OWN, { alias: "home" }, app);
    t.signedIn(MANAGED, {}, "googledrive");
    expect((await t.says(app)).accounts[old]).toBe("INACTIVE");
    const fresh = await t.signIn(app, "work");
    expect(t.h.composio.calls.filter((call) => call.method === "DELETE").map((call) => [call.path, String(call.query)])).toEqual([[`/connected_accounts/${old}`, query]]);
    expect(await t.says(app)).toMatchObject({ accounts: { [fresh]: "ACTIVE" } });
  });

  it("keeps its label, and is not deleted, for an app up to 0.1.227, which was told that it works", async () => {
    const t = await fixture();
    t.ownApp();
    const old = t.signedIn(MANAGED, { alias: "work" });
    t.signedIn(OWN, { alias: "home" });
    expect((await t.ask<{ services: Record<string, Service> }>("/v1/connectors/connected")).body.services.gmail!.accounts).toContainEqual({ id: old, alias: "work", status: "ACTIVE" });
    t.sent();
    expect(await t.ask("/v1/connectors/gmail/authorize", { method: "POST", body: { alias: "work" } })).toEqual({ status: 409, body: { error: 'Account alias "work" is already in use for gmail' } });
    expect(t.sent()).toEqual([ACCOUNTS]);
  });

  it.each([
    { named: OWN, accounts: [MANAGED], told: "ACTIVE", why: "it works as soon as the Session is moved" },
    { named: MANAGED, accounts: [MANAGED, OWN], told: "INACTIVE", why: "the next sign-in would be made under the one it still names" },
  ])("is not deleted while the Session can't be moved to the sign-in app it should name: $why", async ({ named, accounts, told }) => {
    const t = await fixture();
    t.ownApp();
    t.ownApp("zoho_crm", "ac_zoho");
    t.sessionFromBefore({ gmail: named, zoho_crm: "ac_zoho" });
    const [work, ...others] = accounts.map((under, n) => t.signedIn(under, { alias: ["work", "home"][n] }));
    let busy = true;
    // No new Session, and no list to decide what it names: only the one of all the person's accounts.
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => busy && (DECIDING.test(input) || (init?.method === "POST" && input.endsWith("/tool_router/session")))
      ? Response.json({}, { status: 429 })
      : t.h.composio.fetchImpl(input, init));
    expect((await t.says()).accounts[work!]).toBe(told);
    t.sent();
    expect((await t.ask("/v1/connectors/gmail/authorize?usable=1", { method: "POST", body: { alias: "work" } })).status).toBe(409);
    expect(t.sent().filter((request) => request.startsWith("DELETE") || request.endsWith("/link"))).toEqual([]);

    busy = false;
    t.later(HOUR);
    const again = others.length ? await t.signIn("gmail", "work") : work!;
    expect(await t.reached()).toEqual([...others, again]);
  });

  it("gives its label up though the check of the Session never gets its list of accounts", async () => {
    const t = await fixture();
    t.ownApp();
    t.ownApp("zoho_crm", "ac_zoho");
    t.sessionFromBefore({ gmail: MANAGED, zoho_crm: "ac_zoho" });
    const old = t.signedIn(MANAGED, { alias: "work" }), home = t.signedIn(OWN, { alias: "home" });
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => DECIDING.test(input) ? Response.json({}, { status: 429 }) : t.h.composio.fetchImpl(input, init));
    expect((await t.says()).accounts[old]).toBe("INACTIVE");
    const again = await t.signIn("gmail", "work");
    expect(await t.reached()).toEqual([home, again]);
  });

  it.each([OWN, MANAGED])("is never guessed from an answer that leaves the sign-in app out, and the Session stays (%s)", async (named) => {
    const t = await fixture();
    t.ownApp();
    t.sessionFromBefore({ gmail: named });
    const gmail = t.signedIn(undefined);
    await t.reached();
    expect(await t.says()).toEqual({ connected: true, accounts: { [gmail]: "ACTIVE" } });
    expect(t.replaced).toEqual([]);
  });
});

it("deletes and links nothing when the installation moves to someone else's apps while a sign-in link is made", async () => {
  const t = await fixture();
  t.ownApp();
  const other = await t.h.install();
  const old = t.signedIn(MANAGED, { alias: "work" });
  await t.reached();
  t.account(old).status = "EXPIRED";
  t.sent();
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const response = await t.h.composio.fetchImpl(input, init);
    if (input.endsWith(`/tool_router/session/${t.sessionOf()}`)) t.h.d1.db.prepare("UPDATE installations SET shared_user_id = ?, session_id = NULL WHERE id = ?").run(other.userId, t.me.id);
    return response;
  });
  expect(await t.ask("/v1/connectors/gmail/authorize", { method: "POST", body: { alias: "work" } })).toEqual({ status: 503, body: { error: "Connected apps changed. Try again." } });
  expect(t.sent().filter((request) => request.startsWith("DELETE") || request.endsWith("/link"))).toEqual([]);
});

describe("what it costs", () => {
  const ordinary = async (t: Awaited<ReturnType<typeof fixture>>) => {
    t.sent();
    await t.reached();
    await t.otherInstance();
    await t.reached();
    return t.sent();
  };

  it("is nothing for a project without sign-in apps of its own", async () => {
    const t = await fixture();
    t.sessionFromBefore(undefined);
    t.signedIn(MANAGED);
    t.signedIn(undefined, { is_disabled: true }, "notion");
    await t.reached();
    expect(t.sent()).toEqual(["GET /auth_configs", "GET /tool_router/session/<session>", "POST /tool_router/<session>/mcp"]);
    expect(await ordinary(t)).toEqual(["POST /tool_router/<session>/mcp", "POST /tool_router/<session>/mcp"]);
    t.later(HOUR);
    await t.reached();
    expect(t.sent()).toEqual(["GET /auth_configs", "GET /tool_router/session/<session>", "POST /tool_router/<session>/mcp"]);
    expect((await t.says("notion")).connected).toBe(true);
    await t.signIn("gmail", "second");
    expect(t.sent()).not.toContain(MAKE);
    expect(t.names()).toBeUndefined();
  });

  it.each([OWN, MANAGED])("is one list of accounts when the Session is checked, for someone whose Session names their sign-in app (%s)", async (under) => {
    const t = await fixture();
    t.ownApp();
    t.ownApp("zoho_crm", "ac_zoho");
    t.sessionFromBefore({ gmail: under, zoho_crm: "ac_zoho" });
    const gmail = t.signedIn(under);
    expect(await t.reached()).toEqual([gmail]);
    expect(t.h.composio.calls.find(listing)!.query.get("toolkit_slugs")).toBe("gmail,zoho_crm");
    expect(t.sent()).toEqual(["GET /auth_configs", "GET /tool_router/session/<session>", ACCOUNTS, "POST /tool_router/<session>/mcp"]);
    expect(await ordinary(t)).toEqual(["POST /tool_router/<session>/mcp", "POST /tool_router/<session>/mcp"]);
    await t.says();
    expect(t.sent().filter((request) => request !== ACCOUNTS && !request.endsWith("/toolkits"))).toEqual([]);
    await t.signIn("gmail", "second");
    expect(t.sent()).toEqual([ACCOUNTS, "POST /tool_router/session/<session>/link"]);
    t.later(HOUR);
    expect(await t.reached()).toContain(gmail);
    expect([t.sent().filter((request) => request === ACCOUNTS).length, t.replaced]).toEqual([1, []]);
  });

  it("is never a second replacement while two old sign-ins take turns being the latest", async () => {
    const t = await fixture();
    t.ownApp();
    const accounts = [t.signedIn("ac_first"), t.signedIn("ac_second")];
    for (let n = 0; n < 4; n += 1) {
      t.account(accounts[n % 2]!).updated_at = new Date(Date.now()).toISOString();
      await t.reached();
      await t.says();
      await t.otherInstance();
      t.later(HOUR);
    }
    expect(t.replaced).toEqual(["none_yet"]);
    expect(t.names()).toEqual({ gmail: "ac_first" });
  });
});

describe("a Session while Composio has trouble", () => {
  it("stays as it is when the person's accounts cannot be listed, and is checked again as soon as they can", async () => {
    const t = await fixture();
    t.ownApp();
    t.sessionFromBefore({ gmail: OWN });
    const gmail = t.signedIn(MANAGED);
    const notion = t.signedIn(MANAGED, {}, "notion");
    t.h.composio.fail(429, listing);
    expect(await t.reached()).toEqual([notion]);
    expect(t.replaced).toEqual([]);

    expect(await t.says()).toEqual({ connected: true, accounts: { [gmail]: "ACTIVE" } });
    expect(await t.reached()).toEqual([gmail, notion]);
    expect(t.replaced).toEqual(["auth_config_differs"]);
  });

  it("is checked again for the accounts of a list once in five minutes while that check cannot list them in time", async () => {
    const t = await fixture();
    t.ownApp();
    t.sessionFromBefore({ gmail: OWN });
    const gmail = t.signedIn(MANAGED);
    for (let n = 0; n < 3; n += 1) t.h.composio.fail(503, (call) => listing(call) && call.query.has("toolkit_slugs"));
    await t.reached();
    const checks = async () => {
      t.sent();
      await t.ask("/v1/connectors/connected");
      return t.sent().filter((request) => request === "GET /tool_router/session/<session>").length;
    };
    expect([await checks(), await checks(), await checks(), await checks()]).toEqual([0, 1, 0, 0]);
    t.later(6 * MINUTE);
    expect([await checks(), await checks(), await checks()]).toEqual([0, 1, 0]);
    expect(t.replaced).toEqual([]);

    t.later(6 * MINUTE);
    expect([await checks(), await checks()]).toEqual([0, 1]);
    expect(await t.reached()).toEqual([gmail]);
    expect(t.replaced).toEqual(["auth_config_differs"]);
  });

  it("still has the next sign-in made under the project's sign-in app when it was checked without the person's accounts", async () => {
    const t = await fixture();
    t.ownApp();
    t.sessionFromBefore(undefined);
    t.h.composio.fail(429, listing);
    await t.reached();
    expect(t.names()).toBeUndefined();
    expect(t.account(await t.signIn()).auth_config).toEqual({ id: OWN });
  });

  it("passes on the sign-in apps it names to a new one made while the accounts cannot be listed", async () => {
    const t = await fixture();
    t.ownApp();
    t.ownApp("zoho_crm", "ac_zoho");
    t.sessionFromBefore({ gmail: MANAGED }, false);
    const gmail = t.signedIn(MANAGED);
    t.h.composio.fail(503, listing);
    expect(await t.reached()).toEqual([gmail]);
    expect(t.names()).toEqual({ gmail: MANAGED, zoho_crm: "ac_zoho" });
    expect(t.replaced).toEqual(["sandbox_unrecorded"]);
  });

  it("goes on serving the other apps when Composio cannot make the one that would replace it", async () => {
    const t = await fixture();
    t.ownApp();
    t.sessionFromBefore({ gmail: OWN });
    const gmail = t.signedIn(MANAGED);
    const notion = t.signedIn(MANAGED, {}, "notion");
    t.h.composio.fail(503, making);
    for (let n = 0; n < 3; n += 1) expect(await t.reached()).toEqual([notion]);
    expect(await t.says()).toEqual({ connected: true, accounts: { [gmail]: "ACTIVE" } });
    expect(t.made()).toBe(1);

    t.later(6 * MINUTE);
    expect(await t.reached()).toEqual([gmail, notion]);
    expect(t.made()).toBe(2);
  });

  it("waits to be made with the sign-in app of the person's account when Composio cannot make one for now", async () => {
    const t = await fixture();
    t.ownApp();
    const gmail = t.signedIn(MANAGED);
    t.h.composio.fail(503, making);
    expect((await t.ask("/v1/connectors/connected")).status).toBe(503);
    expect(await t.reached()).toEqual([gmail]);
    expect([t.names(), t.made()]).toEqual([{ gmail: MANAGED }, 2]);
  });

  it("is made with the project's sign-in app when Composio refuses the one of an account, so that the other apps work", async () => {
    const t = await fixture();
    t.ownApp();
    const gmail = t.signedIn("ac_deleted");
    const notion = t.signedIn(MANAGED, {}, "notion");
    t.deletedApp("ac_deleted");
    expect(await t.reached()).toEqual([notion]);
    expect(t.names()).toEqual({ gmail: OWN });
    expect(await t.says()).toEqual({ connected: true, accounts: { [gmail]: "ACTIVE" } });
    await t.otherInstance();
    expect(await t.reached()).toEqual([notion]);
    expect(t.made()).toBe(2);
  });

  it("stays when Composio refuses the sign-in app it should name, which is asked for once an hour", async () => {
    const t = await fixture();
    t.ownApp();
    t.sessionFromBefore({ gmail: OWN });
    t.signedIn("ac_deleted");
    const notion = t.signedIn(MANAGED, {}, "notion");
    t.deletedApp("ac_deleted");
    for (let n = 0; n < 3; n += 1) {
      expect(await t.reached()).toEqual([notion]);
      await t.says();
      await t.otherInstance();
      t.later(6 * MINUTE);
    }
    expect([t.sessionOf(), t.made()]).toEqual(["trs_before", 1]);
    t.later(HOUR);
    await t.reached();
    expect([t.sessionOf(), t.made()]).toEqual(["trs_before", 2]);
  });

  it("calls no account that works signed out when Composio refuses another app's sign-in app", async () => {
    const t = await fixture();
    t.ownApp();
    t.ownApp("zoho_crm", "ac_zoho");
    t.sessionFromBefore({ gmail: MANAGED, zoho_crm: "ac_zoho" });
    const works = t.signedIn(MANAGED);
    const wouldWork = t.signedIn(OWN);
    t.signedIn("ac_deleted", {}, "zoho_crm");
    t.deletedApp("ac_deleted");
    for (let n = 0; n < 2; n += 1) {
      expect(await t.reached()).toEqual([works]);
      expect(await t.says()).toEqual({ connected: true, accounts: { [works]: "ACTIVE", [wouldWork]: "ACTIVE" } });
      await t.otherInstance();
    }
  });

  it("still loses the sandbox when Composio refuses the sign-in app it should name", async () => {
    const t = await fixture();
    t.ownApp();
    t.sessionFromBefore({ gmail: OWN }, false);
    t.signedIn("ac_deleted");
    t.deletedApp("ac_deleted");
    await t.reached();
    expect(t.replaced).toEqual(["auth_config_differs,sandbox_unrecorded"]);
    expect([t.sessionOf() === "trs_before", t.names()]).toEqual([false, { gmail: OWN }]);
  });

  it("gets the project's sign-in apps it lacks when a project key may never list accounts, and keeps the others it names", async () => {
    const t = await fixture();
    t.ownApp();
    t.ownApp("zoho_crm", "ac_zoho");
    t.sessionFromBefore({ gmail: MANAGED });
    const gmail = t.signedIn(MANAGED);
    for (let n = 0; n < 9; n += 1) t.h.composio.fail(403, listing);
    expect(await t.reached()).toEqual([gmail]);
    expect(t.names()).toEqual({ gmail: MANAGED, zoho_crm: "ac_zoho" });
    t.sent();
    expect((await t.ask("/v1/connectors/gmail/authorize", { method: "POST" })).status).toBe(200);
    expect(t.sent()).toEqual([ACCOUNTS, "POST /tool_router/session/<session>/link"]);
    await t.otherInstance();
    t.later(HOUR);
    expect(await t.reached()).toEqual([gmail]);
    expect(t.replaced).toEqual(["auth_config_absent"]);
  });

  it("stays as it is when the list of accounts comes in a shape nobody expected", async () => {
    const t = await fixture();
    t.ownApp();
    t.sessionFromBefore({ gmail: MANAGED });
    const gmail = t.signedIn(MANAGED);
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => input.includes("/connected_accounts?") ? Response.json({ accounts: [] }) : t.h.composio.fetchImpl(input, init));
    expect(await t.reached()).toEqual([gmail]);
    expect(t.replaced).toEqual([]);
  });
});
