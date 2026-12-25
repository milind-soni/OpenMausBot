// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { changedAccess, type BotAccessChange } from "../../../shared/bot-access";
import type { AppState, Bot } from "@/state/store";

const links = vi.hoisted(() => ({ opened: [] as string[] }));
const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  answers: {} as Record<string, unknown>,
  refuse: null as null | Error,
}));
vi.mock("@/lib/app-links", async (original) => ({ ...await original<typeof import("@/lib/app-links")>(), openExternalLink: async (url: string) => { links.opened.push(url); } }));
vi.mock("@/state/api", async (original) => ({
  ...await original<typeof import("@/state/api")>(),
  api: async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) as unknown : undefined;
    server.calls.push({ method, path, body });
    if (method !== "GET" && server.refuse) throw server.refuse;
    const answer = server.answers[`${method} ${path.split("?")[0]}`];
    return structuredClone(await (typeof answer === "function" ? (answer as (body: unknown) => unknown)(body) : answer ?? {}));
  },
}));

const { TeamPage } = await import("./TeamPage");
const { monthlyLimit } = await import("./TeamSpending");
const { ApiError } = await import("@/state/api");
const { BotEditorStore, initialState, reducer } = await import("@/state/store");
const { setTeamPeople } = await import("@/state/team-people");
const { openTeamPage } = await import("@/lib/team-page");
const { openTeamSheet, useTeamSheet } = await import("@/lib/team-sheets");
const { setLocale } = await import("@/lib/i18n");

const person = (name: string, role = "member") => ({ email: `${name.toLowerCase()}@acme.test`, name, role });
const OLIVE = person("Olive", "owner"), ADA = person("Ada", "admin"), BOB = person("Bob"), CARA = person("Cara"), DAN = person("Dan");
const bot = (id: string, owner: string | undefined, access: unknown, more: object = {}) =>
  ({ id, name: id[0]!.toUpperCase() + id.slice(1), threadId: `t-${id}`, messages: [], tasks: [], yourAccess: "edit", ...(owner ? { createdBy: owner } : {}), access, ...more }) as unknown as Bot;
const BOTS = [
  bot("helpdesk", ADA.email, { everyone: "chat", people: {} }),
  bot("inbox", BOB.email, { everyone: "none", people: {} }),
  bot("payroll", ADA.email, { everyone: "none", people: { [CARA.email]: "edit", [BOB.email]: "view" } }),
  bot("recruiting", CARA.email, { everyone: "none", people: {} }, { section: "Support" }),
  bot("mine", undefined, { everyone: "none", people: {} }, { defaultBot: { person: BOB.email } }),
];
const caps = (server: object = {}, more: object = {}) => ({ stops: "unattended", savedStops: "unattended", server, bots: { payroll: { dailyUsd: 3 } }, env: { stops: false, server: [], values: { server: {} } }, caps: [], ...more });
const usage = (limits: unknown = caps()) => ({
  groups: [{ key: `user:${BOB.email}`, label: BOB.email, costUsd: 52.18 }, { key: `user:${ADA.email}`, label: ADA.email, costUsd: 86.4 }, { key: "bot", label: "Bot to bot", costUsd: 15 }],
  total: { costUsd: 153.58, turns: 30 }, caps: limits,
});

let host: HTMLDivElement, root: Root, state: AppState;
const sent: Array<{ type: string } & Record<string, unknown>> = [];
const dispatch = (action: Parameters<typeof reducer>[1]) => { sent.push(action); state = reducer(state, action); root.render(tree()); };
const tree = () => createElement(BotEditorStore, {
  value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
  children: createElement(TeamPage),
});
const viewAs = (who: typeof ADA, everybody = [OLIVE, ADA, BOB, CARA, DAN]) => {
  const me = { ...who, you: true as const };
  setTeamPeople({ people: everybody.map((one) => (one === who ? me : one)), me, admin: who.role !== "member", needsYou: [], directMessages: true });
};
const draw = async (config: object = {}, bots = BOTS) => {
  state = { ...initialState, bots, departmentMeta: { ...initialState.departmentMeta, members: { Support: [{ id: "Bob", name: "Bob", email: BOB.email }, { id: "Dan", name: "Dan", email: DAN.email, lead: true }] } },
    config: { team: { id: "team-1", name: "Acme", cloudPage: "https://cloud.test" }, everyBotRules: "", ...config } as unknown as AppState["config"] };
  await act(async () => root.render(tree()));
};
const one = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const press = (target: string | HTMLElement) => act(async () => (typeof target === "string" ? one(target) : target).click());
const button = (name: string) => [...document.querySelectorAll<HTMLElement>("button")].filter((each) => each.textContent === name || each.getAttribute("aria-label") === name).at(-1)!;
const item = (key: string) => [...document.querySelectorAll("[role=menu]")].at(-1)!.querySelector<HTMLElement>(`[data-menu-key="${key}"]`);
const choices = () => [...[...document.querySelectorAll("[role=menu]")].at(-1)!.querySelectorAll<HTMLElement>("[data-menu-key]")].map((each) => each.dataset.menuKey);
const type = (selector: string, text: string) => act(async () => {
  const field = one(selector) as HTMLInputElement | HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const text = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].map((each) => each.textContent);
const heir = ({ email }: typeof BOB) => `[data-team-heir="${email}"] input`;
const writes = () => server.calls.filter((call) => call.method !== "GET");
/** Where things stand in the window, from their upper to their lower edge. */
const standing = (places: Record<string, readonly [number, number]>) => vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
  const [top, bottom] = Object.entries(places).find(([selector]) => this.matches(selector))?.[1] ?? [0, 0];
  return new DOMRect(0, top, 0, bottom - top);
});
const moved = () => vi.mocked(Element.prototype.scrollBy).mock;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollBy = vi.fn();
  setLocale("en");
  Object.assign(server, { calls: [], refuse: null, answers: {
    "GET /api/usage": usage(),
    "PATCH /api/usage/caps": (body: { server?: object }) => ({ ...caps(), ...body, server: { ...caps().server, ...body.server } }),
    "GET /api/admin-activity": { entries: [] },
    ...Object.fromEntries(BOTS.map((each) => [`PATCH /api/bots/${each.id}/access`, (change: BotAccessChange) => ({ bot: { ...each, access: changedAccess(each.access!, change) } })])),
    "PUT /api/team/reports-to": { bots: [{ ...BOTS[1], reportsTo: DAN.email }] },
  } });
  links.opened.length = sent.length = 0;
  viewAs(ADA);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTeamPeople(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("draws nothing for a member and asks the server for nothing", async () => {
  viewAs(BOB);
  await draw();
  expect(document.querySelectorAll("[data-team-page] section, [data-team-page] button")).toHaveLength(0);
  expect(server.calls).toEqual([]);
});

it("lists the people with what they use and spent, and every bot of the team with who made it and who has it", async () => {
  await draw();
  expect(text("[data-team-person]")).toEqual(["AAda (you)Admin$86.40", "BBob4 bots$52.18", "OOliveOwner", "CCara3 bots", "DDan2 bots"]);
  expect([...document.querySelectorAll<HTMLElement>("[data-team-bot]")].map((row) => [row.dataset.teamBot, row.lastElementChild!.textContent])).toEqual([
    ["helpdesk", "Everyone"], ["inbox", "Not shared"], ["payroll", "2 people"], ["recruiting", "2 people"],
  ]);
  expect(one('[data-team-bot="inbox"]').textContent).toContain("Bob");
});

const names = () => [...document.querySelectorAll<HTMLElement>("[data-team-person]")].map((row) => row.dataset.teamPerson!.split("@")[0]);

it("draws the page whole once the amounts are here, and nobody changes places after that", async () => {
  let answer: (value: unknown) => void = () => {};
  server.answers["GET /api/usage"] = () => new Promise((resolve) => { answer = resolve; });
  await draw();
  expect(document.querySelector("[data-team-person], [data-team-part]")).toBeNull();
  await act(async () => answer(usage()));
  expect(names()).toEqual(["ada", "bob", "olive", "cara", "dan"]);
  expect(text("[data-team-alone]")).toEqual(["Bots on their own$15"]);
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => answer({ ...usage(), groups: [{ key: `user:${DAN.email}`, label: DAN.email, costUsd: 400 }] }));
  expect(names()).toEqual(["ada", "bob", "olive", "cara", "dan"]);
  expect(one(`[data-team-person="${DAN.email}"]`).textContent).toContain("$400");
});

it("goes on without the amounts when they take too long or can't be read, and keeps the order it then has", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let answer: (value: unknown) => void = () => {};
  server.answers["GET /api/usage"] = () => new Promise((resolve) => { answer = resolve; });
  await draw();
  await act(async () => vi.advanceTimersByTime(2_000));
  expect(names()).toEqual(["olive", "ada", "bob", "cara", "dan"]);
  expect(one("[data-team-pause]")).not.toBeNull();
  await act(async () => answer(usage()));
  expect(names()).toEqual(["olive", "ada", "bob", "cara", "dan"]);
  expect(one(`[data-team-person="${BOB.email}"]`).textContent).toContain("$52.18");
  await act(async () => root.unmount());
  root = createRoot(host);
  server.answers["GET /api/usage"] = () => { throw new Error("offline"); };
  await draw();
  expect(names()).toEqual(["olive", "ada", "bob", "cara", "dan"]);
  expect(one('[data-team-part="spending"] [role=alert]').textContent).toContain("Could not load what your team spent.");
});

it("changes one person's level on a bot and names nobody else", async () => {
  await draw();
  await press(`[data-team-person="${BOB.email}"]`);
  await press('[data-team-person-bot="payroll"] button');
  await press(item("chat")!);
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/bots/payroll/access", body: { people: { [BOB.email]: "chat" } } }]);
  await press('[data-team-person-bot="payroll"] button');
  await press(item("remove")!);
  expect(writes().at(-1)!.body).toEqual({ people: { [BOB.email]: null } });
  expect(document.querySelector('[data-team-person-bot="payroll"]')).toBeNull();
});

it("says what a person has through everyone or a department, and offers no removing there", async () => {
  await draw();
  await press(`[data-team-person="${BOB.email}"]`);
  expect(one('[data-team-person-bot="helpdesk"]').textContent).toContain("Everyone in Acme");
  expect(one('[data-team-person-bot="recruiting"]').textContent).toContain("Support");
  expect(one('[data-team-person-bot="inbox"]').querySelector("button")).toBeNull();
  await press(button("Helpdesk, Can use"));
  expect(choices()).toEqual(["chat", "edit"]);
});

const listed = () => [...document.querySelectorAll<HTMLElement>("[data-team-person-bot]")].map((row) => row.dataset.teamPersonBot);

it("lists a person's own bots first, then those given to them by name, and folds the ones everyone has", async () => {
  const all = ["alpha", "beta", "gamma", "delta", "epsilon", "omega"].map((id) => bot(id, ADA.email, { everyone: "chat", people: {} }));
  const bots = [...all, bot("yard", ADA.email, { everyone: "none", people: { [BOB.email]: "view" } }), bot("zoo", BOB.email, { everyone: "none", people: {} })];
  server.answers["PATCH /api/bots/yard/access"] = (change: BotAccessChange) => ({ bot: { ...bots[6], access: changedAccess({ everyone: "chat", people: { [BOB.email]: "view" } }, change) } });
  await draw({}, bots);
  await press(`[data-team-person="${BOB.email}"]`);
  expect(listed()).toEqual(["zoo", "yard", "alpha", "beta", "delta"]);
  expect(one("[data-team-person-sheet] [data-team-more]").textContent).toBe("3 more");
  await press('[data-team-person-bot="yard"] button');
  await press(item("remove")!);
  expect(one('[data-team-person-bot="yard"]').textContent, "it is everyone's now").toContain("Everyone in Acme");
  expect(listed(), "and stays where it was").toEqual(["zoo", "yard", "alpha", "beta", "delta"]);
  const last = one('[data-team-person-bot="delta"] button:last-of-type');
  await press("[data-team-person-sheet] [data-team-more]");
  expect(listed()).toEqual(["zoo", "yard", "alpha", "beta", "delta", "epsilon", "gamma", "omega"]);
  expect(document.activeElement!.closest("[data-team-person-bot]"), "the next Tab reaches the first new row").toBe(last.closest("[data-team-person-bot]"));
});

it("folds nothing for the sake of one row, and never a bot given by name", async () => {
  const given = Array.from({ length: 7 }, (_, at) => bot(`g${at}`, ADA.email, { everyone: "none", people: { [BOB.email]: "chat" } }));
  await draw({}, [...given, bot("helpdesk", ADA.email, { everyone: "chat", people: {} })]);
  await press(`[data-team-person="${BOB.email}"]`);
  expect(listed()).toHaveLength(8);
  expect(document.querySelector("[data-team-person-sheet] [data-team-more]")).toBeNull();
});

it("names everyone only where the level comes from everyone, and opens that bot's sharing there", async () => {
  await draw({}, [bot("helpdesk", ADA.email, { everyone: "view", people: { [BOB.email]: "chat" } }), bot("payroll", ADA.email, { everyone: "chat", people: {} })]);
  await press(`[data-team-person="${BOB.email}"]`);
  expect(one('[data-team-person-bot="helpdesk"]').querySelector("[data-team-from-everyone]")).toBeNull();
  let opened: unknown = null;
  const Watch = () => { opened = useTeamSheet(); return null; };
  const beside = document.createElement("div"), watch = createRoot(beside);
  await act(async () => watch.render(createElement(Watch)));
  await press('[data-team-person-bot="payroll"] [data-team-from-everyone]');
  expect(document.querySelector("[data-team-person-sheet]")).toBeNull();
  expect(opened).toEqual({ kind: "share", botId: "payroll" });
  await act(async () => { openTeamSheet(null); watch.unmount(); });
});

it("opens your own row only when you have bots to hand over", async () => {
  await draw();
  await press(`[data-team-person="${ADA.email}"]`);
  await press("[data-team-person-hand]");
  expect(text("[data-team-heir]")).toEqual(["OOlive", "BBob", "CCara", "DDan"]);
  viewAs(OLIVE);
  await draw();
  expect(one(`[data-team-person="${OLIVE.email}"]`).tagName).toBe("DIV");
  expect(one(`[data-team-person="${ADA.email}"]`).tagName).toBe("BUTTON");
});

it("adds a bot for a person by name", async () => {
  await draw();
  await press(`[data-team-person="${DAN.email}"]`);
  await press(button("Add a bot"));
  expect(choices()).toEqual(["inbox", "payroll"]);
  await press(item("payroll")!);
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/bots/payroll/access", body: { people: { [DAN.email]: "chat" } } }]);
  expect(one('[data-team-person-bot="payroll"]')).not.toBeNull();
});

it("hands a person's bots to the one chosen, all at once", async () => {
  await draw();
  await press(`[data-team-person="${BOB.email}"]`);
  await press("[data-team-person-hand]");
  expect((button("Hand over") as HTMLButtonElement).disabled).toBe(true);
  expect(document.querySelector(`[data-team-heir="${BOB.email}"]`)).toBeNull();
  await press(heir(CARA));
  server.refuse = new Error("offline");
  await press(button("Hand over"));
  expect(one("[data-team-hand-over] [role=alert]").textContent).toContain("Try again");
  server.refuse = null;
  await press(heir(DAN));
  expect(document.querySelector("[data-team-hand-over] [role=alert]"), "trying again would hand them to Cara").toBeNull();
  await press(button("Hand over"));
  expect(writes().at(-1)).toEqual({ method: "PUT", path: "/api/team/reports-to", body: { botIds: ["inbox"], email: DAN.email } });
  expect(one('[data-team-bot="inbox"]').textContent).toContain("Dan");
  expect(document.querySelector("[data-team-hand-over]")).toBeNull();
});

it("offers the people to hand over to as one choice for the keyboard", async () => {
  await draw();
  await press(`[data-team-person="${BOB.email}"]`);
  await press("[data-team-person-hand]");
  const radios = [...document.querySelectorAll<HTMLInputElement>("[data-team-hand-over] [role=radiogroup] input[type=radio]")];
  expect(radios.map((radio) => radio.labels![0]!.dataset.teamHeir)).toEqual([OLIVE.email, ADA.email, CARA.email, DAN.email]);
  expect(new Set(radios.map((radio) => radio.name)).size).toBe(1);
  await press(heir(ADA));
  expect(radios.map((radio) => radio.checked)).toEqual([false, true, false, false]);
});

it("tells two people with one name apart by their address, and nobody else", async () => {
  const other = { ...DAN, email: "dan.o@acme.test" };
  viewAs(ADA, [OLIVE, ADA, BOB, DAN, other]);
  await draw({}, [bot("inbox", other.email, { everyone: "none", people: {} }), BOTS[0]!]);
  expect(one(`[data-team-person="${DAN.email}"]`).textContent).toContain("1 bot · dan@acme.test");
  expect(one('[data-team-bot="inbox"]').textContent).toContain("Dan · dan.o@acme.test");
  expect(text("[data-team-page] [data-team-bot], [data-team-page] [data-team-person]").filter((row) => row!.includes("@"))).toHaveLength(3);
  await press(`[data-team-person="${ADA.email}"]`);
  await press("[data-team-person-hand]");
  expect(text("[data-team-heir]")).toEqual(["OOlive", "BBob", "DDandan@acme.test", "DDandan.o@acme.test"]);
});

it("opens a chat with the person, and the website for what only it can do", async () => {
  await draw();
  await press(`[data-team-person="${BOB.email}"]`);
  expect(one("[data-team-person-website]").textContent).toBe("Remove from Acme");
  await press("[data-team-person-website]");
  expect(links.opened).toEqual(["https://cloud.test/team/team-1/people"]);
  await press("[data-team-person-message]");
  expect(sent.at(-1)).toEqual({ type: "showDirect", peer: BOB.email });
});

it("offers changing a role to the Owner alone", async () => {
  await draw();
  await press(`[data-team-person="${OLIVE.email}"]`);
  expect(document.querySelector("[data-team-person-website]")).toBeNull();
  await press(button("Done"));
  await act(async () => viewAs(OLIVE));
  await press(`[data-team-person="${ADA.email}"]`);
  expect(one("[data-team-person-website]").textContent).toBe("Change role or remove");
});

it("says which bot is paused, and leaves what holds every bot to its own row", async () => {
  await draw({ heldBots: ["inbox"], pausedByPerson: { bots: ["inbox"], departments: [] } });
  expect(one('[data-team-bot="inbox"]').lastElementChild!.textContent).toBe("Paused");
  await draw({ heldBots: BOTS.map((each) => each.id), pausedByPerson: { bots: [], departments: [], all: true } });
  expect(one('[data-team-bot="helpdesk"]').lastElementChild!.textContent).toBe("Everyone");
  expect(one("[data-team-pause]").textContent).toBe("All bots are pausedResume");
});

it("pauses every bot only once it is confirmed, and resumes at once", async () => {
  await draw();
  await press("[data-team-pause]");
  expect(writes()).toEqual([]);
  await press(button("Pause"));
  expect(writes()).toEqual([{ method: "POST", path: "/api/paused", body: { kind: "all", paused: true } }]);
  await act(async () => { state = { ...state, config: { ...state.config, pausedByPerson: { bots: [], departments: [], all: true } } as AppState["config"] }; root.render(tree()); });
  await press("[data-team-pause]");
  expect(writes().at(-1)!.body).toEqual({ kind: "all", paused: false });
});

it("hides the switches from a server without them, and writes the one that was changed", async () => {
  await draw();
  expect(document.querySelector("[data-team-rules]")).toBeNull();
  await draw({ teamRules: { makeBots: "everyone", shareWithEveryone: "admins", connectApps: "everyone" } });
  expect(one("[data-team-rules]").getAttribute("aria-expanded")).toBe("false");
  standing({ ".settings-scroll": [60, 800], "[data-team-rules] + div": [760, 892] });
  await press("[data-team-rules]");
  expect(moved().calls, "just far enough for the last one").toEqual([[{ top: 108, behavior: "smooth" }]]);
  const on = () => [...document.querySelectorAll("[data-team-rule] [role=switch]")].map((each) => each.getAttribute("aria-checked"));
  expect(on()).toEqual(["true", "false", "true"]);
  await press('[data-team-rule="makeBots"] [role=switch]');
  await press('[data-team-rule="shareWithEveryone"] [role=switch]');
  expect(writes()).toEqual([{ method: "PUT", path: "/api/team/rules", body: { makeBots: "admins" } }, { method: "PUT", path: "/api/team/rules", body: { shareWithEveryone: "everyone" } }]);
  expect(on()).toEqual(["false", "true", "true"]);
  server.refuse = new ApiError("Only an admin can change this.", 403);
  await press('[data-team-rule="connectApps"] [role=switch]');
  expect(on()).toEqual(["false", "true", "true"]);
  expect(one('[data-team-part="rules"] [role=alert]').textContent).toBe("Only an admin can change this.");
});

it("shows the first line of the rules for every bot and saves what is written", async () => {
  await draw({ everyBotRules: "\nWrite in British English.\nAsk first." });
  expect(one("[data-team-every-bot]").textContent).toBe("Rules for every botWrite in British English.");
  await press("[data-team-every-bot]");
  await type("textarea", "Be brief.");
  server.answers["PUT /api/config"] = { ...state.config, everyBotRules: "Be brief." };
  await press(button("Done"));
  expect(writes()).toEqual([{ method: "PUT", path: "/api/config", body: { everyBotRules: "Be brief." } }]);
  expect(one("[data-team-every-bot]").textContent).toBe("Rules for every botBe brief.");
});

it("sets one monthly limit that stops everything, and keeps every other limit", async () => {
  server.answers["GET /api/usage"] = usage(caps({ dailyTokens: 900 }));
  await draw();
  expect(one("[data-team-spent]").textContent).toBe("This monthAbout $154");
  expect(text("[data-team-alone]")).toEqual(["Bots on their own$15"]);
  await press("[data-team-limit]");
  await type("[data-team-limit-sheet] input", "lots");
  expect((button("Save") as HTMLButtonElement).disabled).toBe(true);
  await type("[data-team-limit-sheet] input", "$1,200");
  await press(button("Save"));
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/usage/caps", body: { stops: "everything", server: { monthlyUsd: 1200 } } }]);
  expect(one("[data-team-limit]").textContent).toContain("$1,200 a month");
  expect(document.querySelector("[data-team-limit-sheet]")).toBeNull();
});

it("says on the limit's own row that it is reached and when bots start again, and no more once it is raised", async () => {
  const cap = (reached: boolean) => ({ scope: "server", period: "month", reached, resetsAt: Date.UTC(2027, 0, 1) });
  server.answers["GET /api/usage"] = usage(caps({ monthlyUsd: 150 }, { stops: "everything", caps: [cap(true)] }));
  server.answers["PATCH /api/usage/caps"] = caps({ monthlyUsd: 300 }, { stops: "everything", caps: [cap(false)] });
  await draw();
  expect(one("[data-team-spent]").textContent).toBe("This monthAbout $154");
  expect(one("[data-team-limit]").textContent).toBe("LimitLimit reached. Bots start again on Jan 1.$150 a month");
  await press("[data-team-limit]");
  await type("[data-team-limit-sheet] input", "300");
  await press(button("Save"));
  expect(one("[data-team-limit]").textContent).toBe("LimitBots stop when it is reached.$300 a month");
});

it("keeps what was typed when the limit is not saved, and says why", async () => {
  await draw();
  await press("[data-team-limit]");
  await type("[data-team-limit-sheet] input", "200");
  server.refuse = new Error("offline");
  await press(button("Save"));
  expect(one("[data-team-limit-sheet] [role=alert]").textContent).toContain("Try again");
  expect((one("[data-team-limit-sheet] input") as HTMLInputElement).value).toBe("200");
  server.refuse = null;
  await press(button("Try again"));
  expect(writes().at(-1)!.body).toMatchObject({ server: { monthlyUsd: 200 }, stops: "everything" });
  await press("[data-team-limit]");
  await type("[data-team-limit-sheet] input", "250");
  server.refuse = new Error("offline");
  await press(button("Save"));
  await type("[data-team-limit-sheet] input", "300");
  expect(button("Try again"), "it would save the amount from before").toBeUndefined();
});

it("sends the limit alone when it is cleared, or when the server's own settings say what a limit stops", () => {
  const env = { stops: false, server: [], values: { server: {} } };
  expect(monthlyLimit({ env }, 0)).toEqual({ server: { monthlyUsd: 0 } });
  expect(monthlyLimit({ env: { ...env, stops: true } }, 200)).toEqual({ server: { monthlyUsd: 200 } });
});

it("reads the history once it is opened, and brings its lines into view when they are here", async () => {
  let answer: (value: unknown) => void = () => {};
  server.answers["GET /api/admin-activity"] = () => new Promise((resolve) => { answer = resolve; });
  await draw();
  expect(server.calls.some((call) => call.path === "/api/admin-activity")).toBe(false);
  await press("[data-team-history]");
  expect(moved().calls).toEqual([]);
  standing({ ".settings-scroll": [60, 800], "[data-team-history] + div": [760, 1500] });
  await act(async () => answer({ entries: [{ type: "admin", at: "2026-12-01T10:00:00Z", who: OLIVE.email, what: "bots", action: "bot.create", target: { kind: "bot", id: "inbox", name: "Inbox" } }] }));
  expect(text("[data-team-history-line] span:first-child")).toEqual(["Olive made Inbox"]);
  expect(moved().calls, "to the top, under the row that was pressed").toEqual([[{ top: 644, behavior: "smooth" }]]);
});

it("goes to the part a link asked for once its numbers are in, and moves nothing but the page's own box", async () => {
  standing({ ".settings-scroll": [60, 800], '[data-team-part="spending"]': [636, 796] });
  await draw();
  await act(async () => openTeamPage(dispatch, "spending"));
  expect(moved().contexts).toEqual([one(".settings-scroll")]);
  expect(moved().calls).toEqual([[{ top: 560 }]]);
});

it("shows an owner alone one person and no bots", async () => {
  viewAs(OLIVE, [OLIVE]);
  server.answers["GET /api/usage"] = { groups: [], total: { costUsd: 0, turns: 0 }, caps: caps() };
  await draw({}, []);
  expect(text("[data-team-person]")).toEqual(["OOlive (you)Owner"]);
  expect(document.querySelector('[data-team-part="bots"]')).toBeNull();
  expect(one("[data-team-spent]").textContent).toBe("This monthNothing yet");
  expect(document.querySelector("[data-team-alone]")).toBeNull();
});
