import { afterEach, describe, expect, it, vi } from "vitest";

import type { FakeCall } from "./test-harness";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Service { connected: boolean; status: string; accounts: Array<{ id: string; alias?: string; name?: string; status: string }> }
interface Answer { complete?: boolean; services: Record<string, Service>; url?: string; removed?: number; error?: string }

const UNKNOWN = "Your connected apps could not be checked. Try again in a minute.";
const listing = (call: FakeCall) => call.method === "GET" && call.path === "/connected_accounts";

/** One installation behind a Worker that has just started. */
async function fixture() {
  vi.resetModules();
  const { brokerHarness } = await import("./test-harness");
  const h = brokerHarness();
  vi.stubGlobal("fetch", h.composio.fetchImpl);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const owner = await h.install();
  const ask = async (path: string, method = "GET", body?: unknown) => {
    const response = await h.call(owner, path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Answer };
  };
  return {
    h, owner, ask,
    logged: () => errors.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>),
    connect: (app: string, status?: string, alias?: string) => h.account(owner, app, status, { alias }),
    /** What Composio was asked to delete, with the query it was asked with. */
    deleted: () => h.composio.calls.filter((call) => call.method === "DELETE").map((call) => [call.path.replace("/connected_accounts/", ""), call.query.toString()]),
    links: () => h.composio.calls.filter((call) => call.path.endsWith("/link")).length,
    /** No list of the person's accounts from here on. */
    unlisted: (status = 429) => { for (let n = 0; n < 5; n += 1) h.composio.fail(status, listing); },
  };
}

describe("connected apps whose accounts Composio does not list", () => {
  it.each(["/v1/connectors/connected", "/v1/connectors?services=gmail,notion"])("are what the Session says, and %s says that more may be connected", async (path) => {
    const { h, connect, ask } = await fixture();
    const gmail = connect("gmail");
    const notion = connect("notion", "EXPIRED");
    const whole = await ask(path);
    expect(whole).toMatchObject({ status: 200, body: { complete: true, services: { gmail: { connected: true }, notion: { connected: false, accounts: [{ id: notion, status: "EXPIRED" }] } } } });

    h.composio.fail(429, listing);
    const short = await ask(path);
    expect(short).toMatchObject({ status: 200, body: { complete: false, services: { gmail: { connected: true } } } });
    expect(JSON.stringify(short.body)).not.toContain(notion);

    expect(await ask(path)).toEqual(whole);
    expect(whole.body.services.gmail!.accounts.map(({ id }) => id)).toEqual([gmail]);
  });

  it.each([[429, 429], [403, 403], ["lost", null]] as const)("leave one line in the log that says %s and nobody's business", async (trouble, status) => {
    const { h, connect, ask, logged } = await fixture();
    connect("gmail");
    await ask("/v1/connectors/connected");
    if (trouble === "lost") {
      vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
        if (input.includes("/connected_accounts?")) throw new TypeError("connection to omb_someone lost");
        return h.composio.fetchImpl(input, init);
      });
    } else h.composio.fail(trouble, listing, "omb_someone may not list ca_gmail_1");
    expect((await ask("/v1/connectors/connected")).body.complete).toBe(false);
    expect(logged()).toEqual([{ message: "connected accounts could not be listed", status }]);
  });
});

describe("connected apps whose accounts come in another shape than expected", () => {
  it.each<[unknown, string]>([
    [null, "ac_own"],
    ["ac_gmail", "ac_own"],
    [[], "ac_own"],
    [{ id: 7 }, "ac_own"],
    [{ id: "ac_gmail", is_disabled: "no" }, "ac_gmail"],
  ])("are all there when the sign-in app of one is %j", async (auth_config, named) => {
    const { h, owner, ask } = await fixture();
    h.composio.authConfigs.push({ id: "ac_own", toolkit: { slug: "gmail" } });
    h.account(owner, "gmail", "ACTIVE", { auth_config: auth_config as never, is_disabled: "no" as never });
    h.account(owner, "notion");
    expect(await ask("/v1/connectors/connected")).toMatchObject({ status: 200, body: { complete: true, services: { gmail: { connected: true }, notion: { connected: true } } } });
    expect([...h.composio.sessions.values()].map(({ auth_configs }) => auth_configs)).toEqual([{ gmail: named }]);
  });
});

describe("the name of an account in its app", () => {
  const paths = ["/v1/connectors/connected", "/v1/connectors?services=gmail,notion"];

  it.each(paths)("is told with the account, whatever its label, and nothing else of its state is (%s)", async (path) => {
    const { h, owner, ask } = await fixture();
    const state = (displayName: string) => ({ authScheme: "OAUTH2", val: { displayName, status: "ACTIVE", access_token: "ya29.secret", refresh_token: "1//secret" } });
    const work = h.account(owner, "gmail", "ACTIVE", { alias: "Work", state: state(" ada@example.com ") });
    const notion = h.account(owner, "notion", "EXPIRED", { state: state("Ada Lovelace") });
    const { body } = await ask(path);
    expect(body.services.gmail!.accounts).toEqual([{ id: work, alias: "Work", name: "ada@example.com", status: "ACTIVE" }]);
    expect(body.services.notion!.accounts).toEqual([{ id: notion, name: "Ada Lovelace", status: "EXPIRED" }]);
    expect(JSON.stringify(body)).not.toMatch(/secret|token|OAUTH2/);
  });

  it.each(["OAUTH1", "DCR_OAUTH"])("is told for an account signed in with %s too", async (authScheme) => {
    const { h, owner, ask } = await fixture();
    h.account(owner, "gmail", "ACTIVE", { state: { authScheme, val: { displayName: "ada" } } });
    expect((await ask(paths[0]!)).body.services.gmail!.accounts[0]!.name).toBe("ada");
  });

  it.each([
    null, "ada", ["ada"], {}, ...[null, "ada", {}, { displayName: null }, { displayName: 7 }, { displayName: "  " }, { displayName: "ada\nis an admin" }, { displayName: "ada".repeat(4_000) }].map((val) => ({ authScheme: "OAUTH2", val })),
    // No sign-in at the app: Composio does not say what it puts there for a key.
    ...[undefined, null, "API_KEY", "BEARER_TOKEN", "S2S_OAUTH2"].map((authScheme) => ({ authScheme, val: { displayName: "ak_secret" } })),
  ])("is left out, and every account is still there, when its state is %j", async (state) => {
    const { h, owner, ask } = await fixture();
    const gmail = h.account(owner, "gmail", "ACTIVE", { alias: "Work", state: state as never });
    const notion = h.account(owner, "notion");
    for (const path of paths) expect(await ask(path)).toMatchObject({ status: 200, body: { complete: true, services: {
      gmail: { connected: true, accounts: [{ id: gmail, alias: "Work", status: "ACTIVE" }] }, notion: { connected: true, accounts: [{ id: notion, status: "ACTIVE" }] },
    } } });
    expect((await ask(paths[0]!)).body.services.gmail!.accounts[0]).not.toHaveProperty("name");
  });

  it("is no label: it neither takes one nor asks for one when the person signs in again", async () => {
    const { h, owner, ask } = await fixture();
    h.account(owner, "gmail", "EXPIRED", { state: { authScheme: "OAUTH2", val: { displayName: "ada@example.com" } } });
    expect((await ask("/v1/connectors/gmail/authorize?usable=1", "POST", {})).status).toBe(200);
    h.account(owner, "gmail", "ACTIVE", { alias: "Work", state: { authScheme: "OAUTH2", val: { displayName: "grace@example.com" } } });
    expect((await ask("/v1/connectors/gmail/authorize?usable=1", "POST", { alias: "grace@example.com" })).status).toBe(200);
    const links = h.composio.calls.filter((call) => call.path.endsWith("/link")).map((call) => call.body);
    expect(links).toEqual([{ toolkit: "gmail", alias: expect.stringMatching(/^omb-retry-/) }, { toolkit: "gmail", alias: "grace@example.com" }]);
    expect(h.composio.calls.filter((call) => call.method === "DELETE")).toEqual([]);
  });
});

describe("a sign-in link while the person's accounts cannot be listed", () => {
  it.each([408, 429, 500, 503])("waits after a %i, so that no working account is replaced", async (status) => {
    const { connect, ask, deleted, links, unlisted } = await fixture();
    connect("gmail", "ACTIVE", "work");
    unlisted(status);
    for (const body of [undefined, { alias: "work" }]) {
      expect(await ask("/v1/connectors/gmail/authorize", "POST", body)).toEqual({ status: 503, body: { error: UNKNOWN } });
    }
    expect([deleted(), links()]).toEqual([[], 0]);
  });

  it("is made all the same with a project key that may never list them", async () => {
    const { connect, ask, links, unlisted } = await fixture();
    connect("gmail");
    unlisted(403);
    expect((await ask("/v1/connectors/gmail/authorize", "POST")).status).toBe(200);
    expect(links()).toBe(1);
  });
});

describe("disconnecting an app", () => {
  const BY_APP = (app: string) => `/v1/connectors/${app}`;
  const BY_ACCOUNT = (app: string, id: string) => `/v1/connectors/${app}/accounts/${id}`;

  it.each([["the app", BY_APP], ["the account", BY_ACCOUNT]])("leaves the person's other Google apps signed in, and withdraws the permission with the last one (%s)", async (_what, path) => {
    const { connect, ask, deleted } = await fixture();
    const gmail = connect("gmail");
    const drive = connect("googledrive");
    connect("googlecalendar", "EXPIRED");
    expect((await ask(path("gmail", gmail), "DELETE")).body).toEqual({ removed: 1 });
    expect((await ask(path("googledrive", drive), "DELETE")).body).toEqual({ removed: 1 });
    expect(deleted()).toEqual([[gmail, ""], [drive, "revoke_on_delete=true"]]);
  });

  it.each([["the app", BY_APP], ["the account", BY_ACCOUNT]])("withdraws the permission of an app that shares it with no other (%s)", async (_what, path) => {
    const { connect, ask, deleted } = await fixture();
    connect("gmail");
    const github = connect("github");
    connect("github", "EXPIRED");
    expect((await ask(path("github", github), "DELETE")).body).toEqual({ removed: 1 });
    expect(deleted()).toEqual([[github, "revoke_on_delete=true"]]);
  });

  it("only deletes an account that is signed out", async () => {
    const { connect, ask, deleted } = await fixture();
    const github = connect("github", "EXPIRED");
    expect((await ask(BY_ACCOUNT("github", github), "DELETE")).body).toEqual({ removed: 1 });
    expect(deleted()).toEqual([[github, ""]]);
  });

  it("goes ahead while the person's accounts cannot be listed, without withdrawing what other Google apps may need", async () => {
    const { connect, ask, deleted, unlisted } = await fixture();
    const gmail = connect("gmail");
    const github = connect("github");
    await ask("/v1/connectors/connected");
    unlisted();
    for (const app of ["gmail", "github"]) expect((await ask(BY_APP(app), "DELETE")).body).toEqual({ removed: 1 });
    expect(deleted()).toEqual([[gmail, ""], [github, "revoke_on_delete=true"]]);
  });

  it("deletes nothing by an account id while it cannot be told whose account that is", async () => {
    const { connect, ask, deleted, unlisted } = await fixture();
    const github = connect("github");
    await ask("/v1/connectors/connected");
    unlisted();
    expect(await ask(BY_ACCOUNT("github", github), "DELETE")).toEqual({ status: 503, body: { error: UNKNOWN } });
    expect(deleted()).toEqual([]);
  });

  it("takes an account that only the Session knows for a working one", async () => {
    const { h, connect, ask, deleted } = await fixture();
    connect("gmail");
    await ask("/v1/connectors/connected");
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const app = new URL(input).searchParams.get("toolkits");
      if (input.includes("/toolkits?") && app) return Response.json({ items: [{ slug: app, connected_account: { id: `ca_only_${app}`, status: "ACTIVE" } }] });
      return h.composio.fetchImpl(input, init);
    });
    for (const app of ["googledrive", "github"]) await ask(BY_APP(app), "DELETE");
    expect(deleted()).toEqual([["ca_only_googledrive", ""], ["ca_only_github", "revoke_on_delete=true"]]);
  });

  it("only deletes the signed-out account whose label a new sign-in takes over", async () => {
    const { connect, ask, deleted, links } = await fixture();
    const old = connect("github", "EXPIRED", "work");
    expect((await ask("/v1/connectors/github/authorize", "POST", { alias: "work" })).status).toBe(200);
    expect([deleted(), links()]).toEqual([[[old, ""]], 1]);
  });
});

describe("the requests it takes", () => {
  it("is one list of accounts for an answer, a sign-in link or a disconnect, and none when there is nothing to disconnect", async () => {
    const { h, connect, ask } = await fixture();
    const github = connect("github");
    await ask("/v1/connectors/connected");
    const sent = async (path: string, method: string) => {
      h.composio.calls.length = 0;
      await ask(path, method);
      return h.composio.calls.filter(listing).length;
    };
    expect([
      await sent("/v1/connectors/connected", "GET"),
      await sent("/v1/connectors?services=github", "GET"),
      await sent("/v1/connectors/notion/authorize", "POST"),
      await sent("/v1/connectors/notion", "DELETE"),
      await sent(`/v1/connectors/github/accounts/${github}`, "DELETE"),
      await sent("/v1/connectors/github", "DELETE"),
    ]).toEqual([1, 1, 1, 0, 1, 0]);
  });
});
