// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPEN_TEAM_RULES } from "../../../shared/team-rules";

const f = vi.hoisted(() => ({ api: vi.fn(), admin: true as boolean | null, open: vi.fn(async () => true), cancel: vi.fn() }));
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api: f.api }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => f.admin }));
vi.mock("@/lib/admin-scope", async (original) => ({
  ...await original<typeof import("@/lib/admin-scope")>(), mayAskAsAdmin: async () => f.admin === true,
  asAdmin: async (_route: string, request: () => Promise<unknown>, refused: unknown) => f.admin === true ? request() : refused,
}));
vi.mock("@/lib/connector-oauth", async (original) => ({ ...await original<typeof import("@/lib/connector-oauth")>(), reserveConnectionPage: () => ({ open: f.open, cancel: f.cancel }) }));

const { AppsPage } = await import("./AppsPage");
const { ConnectHere } = await import("./ConnectHere");
const { connectAppFromBot } = await import("../AppGrantPrompt");
const { githubSignIn } = await import("@/lib/github-sign-in");
const { ChatRowsContext } = await import("../ChatRows");
const { BotEditorStore, initialState } = await import("@/state/store");
const { forgetConnectedApps } = await import("@/lib/connected-apps");
const { setLocale } = await import("@/lib/i18n");

type Answers = Record<string, unknown>;
const EXPIRED = { id: "1", alias: null, status: "EXPIRED" };
const mine = (extra = {}) => ({
  team: { id: "acme", name: "Acme" }, canAddApps: true, shared: { apps: [{ slug: "slack", name: "Slack" }], mcp: ["handbook"] },
  apps: [{ slug: "gmail", name: "Gmail", connected: true, accounts: [{ id: "2", alias: "bob@acme.test", status: "ACTIVE" }] }, { slug: "linear", name: "Linear", connected: false, accounts: [EXPIRED] }],
  mcp: [{ name: "notes", host: "notes.test", connected: false, how: null, offers: "sign-in" }, { name: "inbox", host: "inbox.test", connected: false, how: null, offers: "key" }], ...extra,
});
const TEAM = {
  "GET /api/connectors/connected": { services: { slack: { connected: true, accounts: [{ id: "3", alias: "acme", status: "ACTIVE" }] }, gmail: { connected: true, own: true }, jira: { connected: false, accounts: [EXPIRED] } } },
  "GET /api/mcp/servers": { servers: [
    { name: "handbook", type: "http", url: "https://handbook.test/mcp", headerKeys: [], enabled: true, scope: "team" }, { name: "notes", type: "http", url: "https://notes.test/mcp", headerKeys: [], enabled: true, scope: "person" },
    { name: "drafts", type: "http", url: "https://drafts.test/mcp", headerKeys: [], enabled: false, scope: "team" }, { name: "private", type: "http", url: "https://p.test/mcp", headerKeys: [], enabled: true, scope: "team", bot: "b1" },
  ] },
  "GET /api/connectors/catalog": { cards: [{ slug: "asana", label: "Asana", blurb: "Tasks", logo: null, domain: null }, { slug: "slack", label: "Slack", blurb: "Chat", logo: null, domain: null }], configured: true, mode: "self-hosted", setup: "ready" },
};
let answers: Answers = {};
/** An answer that comes when it is let go. */
const held = (path: string, value: unknown) => {
  const real = f.api.getMockImplementation()!;
  let go = () => {};
  f.api.mockImplementation((at: string, init?: RequestInit) => (at === path ? new Promise((resolve) => { go = () => resolve(value); }) : real(at, init)));
  return () => act(async () => { go(); });
};
let host: HTMLDivElement, root: Root;
const dispatch = vi.fn();
const calls = () => f.api.mock.calls.map(([path, init]) => `${(init as RequestInit | undefined)?.method ?? "GET"} ${path}`);
const settle = async () => { for (let at = 0; at < 6; at += 1) await act(async () => { await Promise.resolve(); }); };
const draw = async (view: () => unknown, state = {}) => {
  const value = { state: { ...initialState, bots: [], config: { team: { id: "acme", name: "Acme" }, composio: { mode: "self-hosted" } }, ...state }, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => root.render(createElement(BotEditorStore, { value: value as never, children: view() as never })));
  await settle();
};
const page = (state = {}) => draw(() => createElement(AppsPage), state);
const row = (id: string) => host.querySelector<HTMLElement>(`[data-app-row="${id}"]`);
const order = () => [...host.querySelectorAll("[data-app-row]")].map((each) => each.getAttribute("data-app-row"));
const line = (id: string) => row(id)?.querySelector<HTMLElement>("[title] + span")?.textContent;
const heard = () => [...host.querySelectorAll("[data-app-row] [role=status]")].map((each) => each.textContent);
const buttons = (within: ParentNode | null) => [...within?.querySelectorAll("button, a[href]") ?? []].map((each) => each.getAttribute("aria-label") ?? each.textContent);
const press = async (target: Element | null | undefined) => { await act(async () => { target!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); }); await settle(); };
const pressIn = (id: string, label: string) => press([...row(id)!.querySelectorAll("button")].find((each) => each.getAttribute("aria-label")?.startsWith(label)));
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const choose = async (id: string, label: string) => { await pressIn(id, "More for"); await press(items().find((item) => item.textContent === label)); };
const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]');
const type = async (field: Element | null | undefined, text: string) => {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text); field!.dispatchEvent(new Event("input", { bubbles: true })); });
  await settle();
};
const submit = async () => { await act(async () => { sheet()!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); }); await settle(); };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  localStorage.clear();
  setLocale("en");
  forgetConnectedApps();
  for (const fn of [f.api, f.cancel, dispatch]) fn.mockReset();
  f.open.mockReset().mockResolvedValue(true);
  f.admin = true;
  answers = { "GET /api/team/my-connections": mine(), "GET /api/team/my-connections?shared=1": mine(), "GET /api/telegram": { state: "unavailable" }, ...TEAM };
  f.api.mockImplementation(async (path: string, init?: RequestInit) => {
    const answer = answers[`${init?.method ?? "GET"} ${path}`];
    if (answer instanceof Error) throw answer;
    if (path.startsWith("/api/github")) throw Object.assign(new Error("no"), { status: 403 });
    return answer ?? {};
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("a member", () => {
  beforeEach(() => { f.admin = false; });
  it("sees their own accounts by name, each saying what it needs, and only names of the team's", async () => {
    await page();
    expect(order()).toEqual(["own:app:gmail", "own:mcp:inbox", "own:app:linear", "own:mcp:notes", "team:mcp:handbook", "team:app:slack"]);
    expect([line("own:app:linear"), line("own:mcp:notes"), line("own:app:gmail"), line("team:app:slack")]).toEqual(["Signed out", "Not connected", "bob@acme.test", undefined]);
    expect(buttons(row("own:app:linear"))).toEqual(["Sign in again: Linear"]);
    expect(buttons(row("own:mcp:inbox"))).toEqual(["Add a key: Inbox"]);
    expect(buttons(row("team:app:slack")), "nothing to press").toEqual([]);
  });
  it("finds a row where it was once its app is connected, and hears how that went", async () => {
    answers["POST /api/team/my-connections/apps/linear/connect"] = { url: "https://sign.test/linear" };
    await page();
    const before = order(), [gmail, linear] = mine().apps;
    expect(heard(), "nothing runs").toEqual([]);
    await pressIn("own:app:linear", "Sign in again");
    expect(heard()).toEqual(["Finish signing in on the page that opened."]);
    answers["GET /api/team/my-connections"] = answers["GET /api/team/my-connections?shared=1"] = mine({ apps: [gmail, { ...linear, connected: true, accounts: [{ id: "9", alias: null, status: "ACTIVE" }] }] });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await settle();
    expect(heard()).toEqual(["Connected"]);
    expect(order()).toEqual(before);
  });
  it("sees an app they add where its name stands, brought into view", async () => {
    answers["GET /api/team/my-connections?catalog=1"] = { cards: [{ slug: "trello", label: "Trello", blurb: "Boards", logo: null, domain: null }] };
    answers["POST /api/team/my-connections/apps/trello/connect"] = { url: "https://sign.test/trello" };
    const shown = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    await page();
    await press(host.querySelector("[data-apps-add]"));
    await press(sheet()!.querySelector('[data-add-card="trello"]'));
    expect(order().filter((id) => id!.startsWith("own:")).at(-1)).toBe("own:app:trello");
    expect(shown.mock.contexts).toEqual([row("own:app:trello")]);
    shown.mockRestore();
  });
  it("shows an app that brings no mark of its own with its picture, as a bot's settings do", async () => {
    await page();
    expect(row("team:app:slack")!.querySelector("img")?.getAttribute("src")).toBe("https://logos.composio.dev/api/slack");
  });
  it("asks only for what a member may read", async () => {
    await page();
    expect([...new Set(calls())].sort()).toEqual(["GET /api/github/sign-in", "GET /api/team/my-connections?shared=1", "GET /api/telegram"]);
  });
  it("adds an app as their own at once, with no question, and none by address", async () => {
    answers["GET /api/team/my-connections?catalog=1"] = { cards: [{ slug: "asana", label: "Asana", blurb: "Tasks", logo: null, domain: null }] };
    answers["POST /api/team/my-connections/apps/asana/connect"] = { url: "https://sign.test/asana" };
    await page();
    await press(host.querySelector("[data-apps-add]"));
    await type(sheet()!.querySelector("input"), "https://mcp.example.test/mcp");
    expect(sheet()!.textContent).toContain("Ask an admin to add an MCP server.");
    await type(sheet()!.querySelector("input"), "asa");
    await press(sheet()!.querySelector('[data-add-card="asana"]'));
    expect(sheet()).toBeNull();
    expect(f.open).toHaveBeenCalledWith("https://sign.test/asana");
    expect(f.api.mock.calls.find(([path]) => path.endsWith("/asana/connect"))![1]).toMatchObject({ body: '{"add":true}' });
    expect(line("own:app:asana")).toBe("Finish signing in on the page that opened.");
    expect(calls().some((call) => call.includes("/api/connectors") || call.includes("/api/mcp/"))).toBe(false);
  });
  it("loses Add while the page is open, as soon as the team keeps connecting apps to its admins", async () => {
    const config = { team: { id: "acme", name: "Acme" }, composio: { mode: "self-hosted" } };
    await page({ config: { ...config, teamRules: OPEN_TEAM_RULES } });
    expect(host.querySelector("[data-apps-add]")).toBeTruthy();
    answers["GET /api/team/my-connections?shared=1"] = mine({ canAddApps: false });
    await page({ config: { ...config, teamRules: { ...OPEN_TEAM_RULES, connectApps: "admins" } } });
    expect(host.querySelector("[data-apps-add]")).toBeNull();
  });
  it("has no Add where no app can be their own", async () => {
    answers["GET /api/team/my-connections?shared=1"] = mine({ canAddApps: false });
    await page();
    expect(host.querySelector("[data-apps-add]")).toBeNull();
  });
  it("offers no sign-in that can't work until an admin added the team's key", async () => {
    answers["GET /api/team/my-connections?shared=1"] = mine({ canAddApps: false, ownApps: "needs-key" });
    await page();
    expect(line("own:app:linear")).toBe("Ask an admin to finish setting up apps.");
    expect(buttons(row("own:app:linear"))).toEqual([]);
    expect(buttons(row("own:mcp:notes"))).toEqual(["Connect: Notes"]);
  });
  it("disconnects their own", async () => {
    await page();
    await choose("own:app:gmail", "Disconnect");
    expect(calls()).toContain("DELETE /api/team/my-connections/apps/gmail");
  });
  it("types a key for a server without a sign-in, and hears why it was refused", async () => {
    answers["PUT /api/team/my-connections/mcp/inbox/key"] = new Error("Paste the key alone.");
    await page();
    await pressIn("own:mcp:inbox", "Add a key");
    await type(sheet()!.querySelector("input"), "my-own-key-123");
    await submit();
    expect(sheet()!.querySelector('[role="alert"]')!.textContent).toBe("Paste the key alone.");
    answers["PUT /api/team/my-connections/mcp/inbox/key"] = { ok: true };
    await submit();
    expect(sheet()).toBeNull();
  });
});

describe("an admin", () => {
  it("sees the team's connections with a menu, never a person's or one bot's own among them", async () => {
    await page();
    expect(order().filter((id) => id!.startsWith("team:"))).toEqual(["team:mcp:drafts", "team:mcp:handbook", "team:app:jira", "team:app:slack"]);
    expect([line("team:app:jira"), line("team:app:slack"), line("team:mcp:drafts"), line("team:mcp:handbook")]).toEqual(["Signed out", "acme", "Off", "handbook.test"]);
    await pressIn("team:mcp:handbook", "More for");
    expect(items().map((item) => item.textContent)).toEqual(["Which bots", "Test", "Remove"]);
  });
  it("asks before taking a connection from the whole team", async () => {
    await page();
    await choose("team:app:slack", "Disconnect");
    expect(calls()).not.toContain("DELETE /api/connectors/slack");
    expect(sheet()!.textContent).toContain("Disconnect Slack?");
    await submit();
    expect(calls()).toContain("DELETE /api/connectors/slack");
    expect(sheet()).toBeNull();
  });
  it("tests a server, and reads how it went in its row", async () => {
    answers["POST /api/mcp/servers/handbook/test"] = { ok: true, tools: [1, 2] };
    await page();
    await choose("team:mcp:handbook", "Test");
    expect(line("team:mcp:handbook")).toBe("Works, with 2 tools");
    expect(heard()).toEqual(["Works, with 2 tools"]);
  });
  it("reads in plain words that a test or a sign-in didn't get through, and can try again", async () => {
    answers["POST /api/mcp/servers/handbook/test"] = answers["POST /api/connectors/jira/authorize"] = new TypeError("Failed to fetch");
    answers["GET /api/connectors?services=jira"] = { services: {} };
    await page();
    await choose("team:mcp:handbook", "Test");
    expect(line("team:mcp:handbook")).toBe("That didn't work. Try again.");
    await pressIn("team:app:jira", "Sign in again");
    expect(line("team:app:jira")).toBe("The sign-in wasn't finished.");
    expect(buttons(row("team:app:jira"))).toContain("Try again: Jira");
  });
  it("says who signs in to an app, and opens the sign-in at once", async () => {
    answers["POST /api/connectors/asana/authorize"] = { url: "https://sign.test/asana" };
    answers["GET /api/connectors?services=asana"] = { services: {} };
    await page();
    await press(host.querySelector("[data-apps-add]"));
    expect([...sheet()!.querySelectorAll("[data-add-card]")].map((card) => card.getAttribute("data-add-card")), "not what the team has").toEqual(["asana"]);
    await press(sheet()!.querySelector('[data-add-card="asana"]'));
    await press(sheet()!.querySelectorAll('input[type="radio"]')[1]);
    await submit();
    expect(calls().filter((call) => /scopes|asana/.test(call))).toEqual(["PUT /api/team/connection-scopes", "GET /api/connectors?services=asana", "POST /api/connectors/asana/authorize"]);
    expect(line("team:app:asana")).toBe("Finish signing in on the page that opened.");
    await pressIn("team:app:asana", "Cancel");
    expect(row("team:app:asana")).toBeNull();
  });
  it("adds a pasted server for each person and signs in to it as themselves", async () => {
    answers["POST /api/mcp/servers/linear/test"] = { ok: false, auth: "required" };
    answers["POST /api/team/my-connections/mcp/linear/sign-in"] = { auth: { authorizationUrl: "https://sign.test/linear", flowId: "f" } };
    await page();
    await press(host.querySelector("[data-apps-add]"));
    await type(sheet()!.querySelector("input"), "https://mcp.linear.app/mcp");
    await submit();
    expect(sheet()!.querySelector<HTMLInputElement>("input")!.value).toBe("linear");
    await submit();
    expect(f.open).toHaveBeenCalledWith("https://sign.test/linear");
    expect(calls()).not.toContain("POST /api/mcp/servers/linear/sign-in");
    expect(line("own:mcp:linear")).toBe("Finish signing in on the page that opened.");
  });
  it("leaves a server off, and in the list, when Cancel is pressed while it is tested", async () => {
    await page();
    await press(host.querySelector("[data-apps-add]"));
    await type(sheet()!.querySelector("input"), "https://mcp.linear.app/mcp");
    await submit();
    await press(sheet()!.querySelectorAll('input[type="radio"]')[1]);
    answers["GET /api/mcp/servers"] = { servers: [...TEAM["GET /api/mcp/servers"].servers, { name: "linear", type: "http", url: "https://mcp.linear.app/mcp", headerKeys: [], enabled: false, scope: "team" }] };
    const go = held("/api/mcp/servers/linear/test", { ok: false, auth: "required" });
    await submit();
    expect(line("team:mcp:linear")).toBe("Connecting…");
    await pressIn("team:mcp:linear", "Cancel");
    expect(line("team:mcp:linear")).toBe("Off");
    await go();
    await settle();
    expect(calls().filter((call) => /PATCH|sign-in/.test(call) && call.includes("linear"))).toEqual([]);
    expect(f.open).not.toHaveBeenCalled();
    expect(line("team:mcp:linear")).toBe("Off");
  });
  it("signs in to a server that is on already, so it works even when this page is left meanwhile", async () => {
    answers["POST /api/mcp/servers/drafts/test"] = { ok: false, auth: "required" };
    answers["POST /api/mcp/servers/drafts/sign-in"] = { auth: { authorizationUrl: "https://sign.test/drafts", flowId: "f" } };
    await page();
    await pressIn("team:mcp:drafts", "Turn on");
    expect(calls().filter((call) => call.includes("drafts"))).toEqual(["POST /api/mcp/servers/drafts/test", "PATCH /api/mcp/servers/drafts", "POST /api/mcp/servers/drafts/sign-in"]);
    expect(f.open).toHaveBeenCalledWith("https://sign.test/drafts");
  });
  it("puts the focus on the list when the row it was on is gone", async () => {
    await page();
    await choose("team:mcp:handbook", "Remove");
    answers["GET /api/mcp/servers"] = { servers: [] };
    await submit();
    expect(row("team:mcp:handbook")).toBeNull();
    expect(document.activeElement?.querySelector("[data-app-row]")).toBeTruthy();
    expect(document.activeElement).not.toBe(document.body);
  });
  it("holds the place of the rows until all of them are here", async () => {
    const arrive = held("/api/mcp/servers", TEAM["GET /api/mcp/servers"]);
    await page();
    expect(host.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe("Apps");
    expect(host.querySelector("[data-app-row]"), "not half of them").toBeNull();
    await arrive();
    await settle();
    expect(host.querySelector('[role="status"][aria-label="Apps"]')).toBeNull();
    expect(row("team:mcp:handbook")).not.toBeNull();
  });
  it("waits a moment for GitHub and Telegram too, whose rows would push the team's down", async () => {
    const arrive = held("/api/telegram", { state: "off" });
    await page();
    expect(host.querySelector("[data-app-row]")).toBeNull();
    await arrive();
    await settle();
    expect([row("telegram"), row("team:mcp:handbook")].every(Boolean)).toBe(true);
  });
  it("keeps what loaded and offers to try again when a part didn't", async () => {
    answers["GET /api/mcp/servers"] = new Error("down");
    await page();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("This didn't load.");
    expect(row("own:app:gmail"), "her own did").not.toBeNull();
    answers["GET /api/mcp/servers"] = TEAM["GET /api/mcp/servers"];
    await press([...host.querySelectorAll("button")].find((each) => each.textContent === "Try again"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(row("team:mcp:handbook")).not.toBeNull();
  });
});

describe("from a bot's settings", () => {
  const BOT = { id: "b1", name: "Scout", threadId: "t1", messages: [], tasks: [], modelSelection: { instanceId: "claude", model: "opus" }, composio: false, mcpServers: ["handbook"] };
  const instances = [{ instanceId: "claude", driverKind: "claude", capabilities: { composioMcp: true } }];
  const fromBot = async (bot = BOT) => {
    connectAppFromBot(dispatch, "b1");
    dispatch.mockClear();
    await page({ bots: [bot], instances });
  };
  const did = () => dispatch.mock.calls.map(([action]) => action);
  const BACK = [{ type: "togglePlugins", open: false }, expect.objectContaining({ type: "toggleSettings", open: true, botId: "b1", section: "access" })];
  it("opens with what can be added, and goes back to the bot when nothing is chosen", async () => {
    await fromBot();
    expect(sheet()!.querySelector("[data-add-card]")).toBeTruthy();
    await press([...sheet()!.querySelectorAll("button")].find((each) => each.textContent === "Cancel"));
    expect(did()).toEqual(BACK);
  });
  it("goes back once the app is connected, with it on for that bot", async () => {
    answers["POST /api/connectors/asana/authorize"] = { url: "https://sign.test/asana" };
    answers["GET /api/connectors?services=asana"] = { services: {} };
    await fromBot();
    await press(sheet()!.querySelector('[data-add-card="asana"]'));
    expect(sheet()!.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.checked, "one account").toBe(true);
    await submit();
    expect(did(), "not before the sign-in is done").toEqual([]);
    answers["GET /api/connectors?services=asana"] = { services: { asana: { connected: true, accounts: [{ id: "9", alias: null, status: "ACTIVE" }] } } };
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await settle();
    expect(did()[0]).toMatchObject({ type: "updateBot", botId: "b1", patch: { composio: true } });
    expect(did().slice(1)).toEqual(BACK);
  });
  it("adds a server to the ones the bot was given", async () => {
    const given = { ...BOT, mcpServers: ["handbook", "linear"] };
    answers["POST /api/mcp/servers/linear/test"] = { ok: true, tools: [] };
    answers["PATCH /api/bots/b1"] = { bot: given };
    await fromBot();
    await type(sheet()!.querySelector("input"), "https://mcp.linear.app/mcp");
    await submit();
    await submit();
    const saved = f.api.mock.calls.filter(([path]) => path === "/api/bots/b1").map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(saved).toEqual([{ mcpSwitch: { name: "linear", on: true } }]);
    expect(did()).toHaveLength(3);
    expect(did()).toEqual(expect.arrayContaining([{ type: "botPatched", bot: given }, ...BACK]));
  });
  it("asks nothing and goes nowhere when it is opened from the list", async () => {
    await page({ bots: [BOT], instances });
    expect(sheet()).toBeNull();
  });
});

describe("GitHub", () => {
  const github = (state: string) => { const real = f.api.getMockImplementation()!; f.api.mockImplementation(async (path: string, init?: RequestInit) => (path.startsWith("/api/github") ? { state, login: "bob", source: "web" } : real(path, init))); return githubSignIn.refresh(); };
  it("is not offered to a member once only admins add apps, but stays for one who is signed in", async () => {
    f.admin = false;
    const rules = { config: { team: { id: "acme", name: "Acme" }, composio: { mode: "self-hosted" }, teamRules: { ...OPEN_TEAM_RULES, connectApps: "admins" } } };
    await act(async () => { await github("signed-out"); });
    await page(rules);
    expect(row("github-sign-in")).toBeNull();
    await page();
    expect(row("github-sign-in")).not.toBeNull();
    await act(async () => { await github("signed-in"); });
    await page(rules);
    expect(line("github-sign-in")).toBe("@bob");
  });
  it("says what it is for as soon as the catalog's GitHub is being added beside it", async () => {
    f.admin = false;
    answers["GET /api/team/my-connections?catalog=1"] = { cards: [{ slug: "github", label: "GitHub", blurb: "Issues", logo: null, domain: null }] };
    answers["POST /api/team/my-connections/apps/github/connect"] = { url: "https://sign.test/github" };
    await act(async () => { await github("signed-out"); });
    await page();
    const named = () => ["own:app:github", "github-sign-in"].map((id) => row(id)?.querySelector("span[dir=auto]")?.textContent);
    expect(named()).toEqual([undefined, "GitHub"]);
    await press(host.querySelector("[data-apps-add]"));
    await press(sheet()!.querySelector('[data-add-card="github"]'));
    expect(named()).toEqual(["GitHub", "GitHub for code"]);
  });
});

describe("Connect in a message", () => {
  const say = (text: string) => draw(() => createElement("p", null, text, createElement(ConnectHere, {})));
  const button = () => host.querySelector("button");
  beforeEach(() => { f.admin = false; });
  it("signs in to the app the sentence names, and says when it is connected", async () => {
    answers["POST /api/team/my-connections/apps/linear/connect"] = { url: "https://sign.test/linear" };
    await say("Connect your Linear here: ");
    await press(button());
    expect(f.open).toHaveBeenCalledWith("https://sign.test/linear");
    expect(host.textContent).toContain("Finish signing in on the page that opened.");
    answers["GET /api/team/my-connections"] = mine({ apps: [{ slug: "linear", name: "Linear", connected: true, accounts: [{ id: "9", alias: null, status: "ACTIVE" }] }] });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await settle();
    expect(host.querySelector('[data-connect-here="done"]')!.textContent).toBe("Connected");
  });
  it("lets the bot go on by itself, unless somebody wrote since", async () => {
    const connected = mine({ apps: [{ slug: "linear", name: "Linear", connected: true, accounts: [{ id: "9", alias: null, status: "ACTIVE" }] }] });
    const inChat = async (last: string) => {
      dispatch.mockClear();
      answers["GET /api/team/my-connections"] = connected;
      const link = createElement("p", null, "Connect your Linear here: ", createElement(ConnectHere, { key: last, messageId: "ask" }));
      const messages = [{ id: "ask", kind: "text" }, { id: "steps", kind: "digest" }, ...(last === "ask" ? [] : [{ id: last, kind: "text" }])];
      await draw(() => createElement(ChatRowsContext, { value: { botId: "b1", threadId: "t1" } as never }, link), { bots: [{ id: "b1", threadId: "t1", messages }] });
      await press(button());
      expect(host.textContent).toContain("Connected");
      return dispatch.mock.calls.map(([action]) => action);
    };
    expect(await inChat("ask")).toEqual([{ type: "send", botId: "b1", threadId: "t1", text: "I connected Linear." }]);
    expect(await inChat("later")).toEqual([]);
  });
  it("opens Apps when the sentence names none, or one that takes a key", async () => {
    for (const text of ["Connect it here: ", "Connect your inbox here: "]) {
      dispatch.mockClear();
      await say(text);
      await press(button());
      expect(dispatch).toHaveBeenCalledWith({ type: "togglePlugins", open: true, surface: "apps" });
    }
    expect(f.open).not.toHaveBeenCalled();
    await page();
    expect(row("own:mcp:inbox")!.contains(document.activeElement), "at the one the sentence named").toBe(true);
  });
  it("does nothing more when Cancel is pressed while it looks", async () => {
    await say("Connect it here: ");
    const go = held("/api/team/my-connections", mine());
    await press(button());
    await press(button());
    expect(button()!.textContent).toBe("Connect");
    await go();
    await settle();
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
  });
  it("offers the page as a link when the browser kept it closed", async () => {
    f.open.mockResolvedValue(false);
    answers["POST /api/team/my-connections/apps/linear/connect"] = { url: "https://sign.test/linear" };
    await say("Connect your Linear here: ");
    await press(button());
    expect(host.querySelector("a")!.getAttribute("href")).toBe("https://sign.test/linear");
  });
});
