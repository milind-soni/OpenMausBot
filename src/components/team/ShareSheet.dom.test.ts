// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { changedAccess, type BotAccess, type BotAccessChange } from "../../../shared/bot-access";
import { OPEN_TEAM_RULES } from "../../../shared/team-rules";
import type { InboxView } from "../../../shared/inbox";
import type { AppState, Bot } from "@/state/store";

const links = vi.hoisted(() => ({ opened: [] as string[] }));
const server = vi.hoisted(() => ({
  bot: {} as Record<string, unknown>,
  calls: [] as Array<{ path: string; body: Record<string, unknown> }>,
  refuse: null as null | Error,
  hold: null as null | Promise<void>,
}));
vi.mock("@/lib/app-links", async (original) => ({ ...await original<typeof import("@/lib/app-links")>(), openExternalLink: async (url: string) => { links.opened.push(url); } }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    server.calls.push({ path, body });
    await server.hold;
    if (server.refuse) throw server.refuse;
    if (path.endsWith("/access")) server.bot = { ...server.bot, access: changedAccess(server.bot.access as BotAccess, body as BotAccessChange) };
    if (path.endsWith("/reports-to")) {
      const access = server.bot.access as BotAccess, before = server.bot.createdBy as string;
      const people: Record<string, string> = { ...access.people, [before]: "edit" };
      delete people[body.email as string];
      server.bot = { ...server.bot, reportsTo: body.email, access: { ...access, people } };
    }
    if (path.startsWith("/api/sidebar-sections")) {
      const section = decodeURIComponent(path.split("section=")[1]!), inside = (body.addBotIds as string[]).length > 0;
      server.bot = { ...server.bot, section: inside ? section : undefined };
      return { sections: [section], bots: [server.bot] };
    }
    return { bot: server.bot };
  }),
}));

const { ShareSheet } = await import("./ShareSheet");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setTeamPeople } = await import("@/state/team-people");
const { setInboxView } = await import("@/state/inbox");
const { setLocale } = await import("@/lib/i18n");

const person = (name: string, role = "member") => ({ email: `${name.toLowerCase()}@acme.test`, name, role });
const ADA = person("Ada", "admin"), OLIVE = person("Olive", "owner"), BOB = person("Bob"), CARA = person("Cara"), DAN = person("Dan"), EVE = person("Eve");
const EVERYBODY = [ADA, OLIVE, BOB, CARA, DAN, EVE];
const viewAs = (who: typeof ADA) => {
  const me = { ...who, you: true as const };
  setTeamPeople({ people: EVERYBODY.map((one) => (one === who ? me : one)), me, admin: who.role !== "member", needsYou: [] });
};

let host: HTMLDivElement, root: Root, state: AppState;
const onClose = vi.fn(), sent: Array<{ type: string } & Record<string, unknown>> = [];
const draw = () => act(async () => root.render(createElement(BotEditorStore, {
  value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
  children: createElement(ShareSheet, { bot: state.bots[0]!, onClose }),
})));
const dispatch = (action: { type: string } & Record<string, unknown>) => {
  sent.push(action);
  if (action.type === "botPatched") { state = { ...state, bots: [action.bot as Bot] }; root.render(tree()); }
};
const tree = () => createElement(BotEditorStore, {
  value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
  children: createElement(ShareSheet, { bot: state.bots[0]!, onClose }),
});
/** Opens the sheet on what the server has, as a page just loaded does. */
const open = async (fields: Record<string, unknown> = {}, members: AppState["departmentMeta"]["members"] = {}, teamRules = OPEN_TEAM_RULES) => {
  server.bot = { id: "payroll", name: "Payroll", threadId: "t", messages: [], tasks: [], createdBy: ADA.email, yourAccess: "edit", access: { everyone: "none", people: {} }, ...server.bot, ...fields };
  state = { ...initialState, bots: [server.bot as unknown as Bot], departmentMeta: { ...initialState.departmentMeta, members },
    config: { team: { id: "team-1", name: "Acme", cloudPage: "https://cloud.test" }, teamRules } as unknown as AppState["config"] };
  await draw();
};
const reload = async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  await open();
};
const rows = () => Object.fromEntries([...document.querySelectorAll<HTMLElement>("[data-share-row]")].map((row) => {
  const who = row.dataset.shareRow!.replace("@acme.test", "");
  return [who, (row.querySelector("button") ?? row.lastElementChild!).textContent];
}));
const field = () => document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const press = (key: string) => act(async () => { field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const offered = () => [...document.querySelectorAll<HTMLElement>("[data-share-suggestion]")].map((one) => one.dataset.shareSuggestion!.replace("@acme.test", ""));
/** The menu opened last: one just closed may still be leaving. */
const item = (key: string) => [...document.querySelectorAll("[role=menu]")].at(-1)!.querySelector<HTMLElement>(`[data-menu-key="${key}"]`)!;
const openMenu = (who: string) => act(async () => document.querySelector<HTMLElement>(`:is([data-share-row="${who}"], [data-share-row="${who}@acme.test"]) button`)!.click());
const choices = () => [...[...document.querySelectorAll("[role=menu]")].at(-1)!.querySelectorAll<HTMLElement>("[data-menu-key]")].map((one) => one.dataset.menuKey);
const choose = async (who: string, key: string) => {
  await openMenu(who);
  await act(async () => item(key).click());
};
const button = (name: string) => [...document.querySelectorAll("button")].find((one) => one.textContent === name || one.getAttribute("aria-label") === name)!;
const heard = () => document.querySelector('[data-share-sheet] [role="status"]')!.textContent;
const saved = () => server.bot.access;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  Object.assign(server, { bot: {}, calls: [], refuse: null, hold: null });
  links.opened.length = sent.length = 0;
  onClose.mockReset();
  viewAs(ADA);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTeamPeople(null);
  setInboxView(null);
  vi.unstubAllGlobals();
});

it("adds a teammate from the keyboard, at once and as Can use, and shows the same after a reload", async () => {
  await open({ access: { everyone: "none", people: { [DAN.email]: "edit" } } });
  expect(document.activeElement).toBe(field());
  expect(field().getAttribute("aria-expanded"), "nothing covers the list before anything is typed").toBe("false");
  await type("e");
  expect(offered()).toEqual(["eve"]);
  await type("a");
  expect(document.querySelector('[data-share-suggestions] [role="status"]')?.textContent, "an admin already edits every bot").toBe("Ada already has access.");
  let answer = () => {};
  server.hold = new Promise((resolve) => { answer = resolve; });
  await type("ca");
  await press("Enter");
  expect(rows(), "before the server answers").toEqual({ everyone: "No access", ada: "Owner", cara: "Can use", dan: "Can edit" });
  expect(field().value).toBe("");
  await act(async () => answer());
  expect(saved()).toEqual({ everyone: "none", people: { [DAN.email]: "edit", [CARA.email]: "chat" } });
  await reload();
  expect(rows()).toEqual({ everyone: "No access", ada: "Owner", cara: "Can use", dan: "Can edit" });
});

it("Enter never closes the sheet, and Escape closes the suggestions first", async () => {
  await open();
  await press("Enter");
  await type("ada");
  await press("Enter");
  expect(onClose).not.toHaveBeenCalled();
  await press("Escape");
  expect(document.querySelector("[data-share-suggestions]")).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  await press("Escape");
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("says who is not on the team, and lets an admin invite them", async () => {
  await open();
  await type("frank@acme.test");
  expect(document.querySelector('[data-share-suggestions] [role="status"]')?.textContent).toBe("Not on Acme yet.");
  await press("Enter");
  expect(links.opened).toHaveLength(1);
  expect(links.opened[0]).toContain("https://cloud.test/team/team-1/");
  await act(async () => viewAs(BOB));
  await reload();
  await type("frank@acme.test");
  expect(document.querySelector('[data-share-suggestions] [role="status"]')?.textContent).toBe("Not on Acme yet.");
  expect(document.querySelector("[data-share-invite]")).toBeNull();
});

it("changes and removes a person, one save after another, each on top of the last", async () => {
  await open({ access: { everyone: "none", people: { [BOB.email]: "view", [CARA.email]: "chat" } } });
  await openMenu("bob");
  expect(choices(), "Can view only where someone has it").toEqual(["view", "chat", "edit", "owner", "remove"]);
  await act(async () => item("edit").click());
  await openMenu("cara");
  expect(choices()).toEqual(["chat", "edit", "owner", "remove"]);
  await act(async () => item("remove").click());
  expect(server.calls.map((call) => call.body)).toEqual([
    { people: { [BOB.email]: "edit" } },
    { people: { [CARA.email]: null } },
  ]);
  expect(rows()).toEqual({ everyone: "No access", ada: "Owner", bob: "Can edit" });
});

it("two quick changes keep each other, and what a teammate changed in between", async () => {
  await open({ access: { everyone: "none", people: { [BOB.email]: "chat" } } });
  let answer = () => {};
  server.hold = new Promise((resolve) => { answer = resolve; });
  await choose("bob", "edit");
  await choose("everyone", "chat");
  expect(rows()).toEqual({ everyone: "Can use", ada: "Owner", bob: "Can edit" });
  expect(server.calls, "one save at a time").toHaveLength(1);
  await act(async () => answer());
  expect(saved()).toEqual({ everyone: "chat", people: { [BOB.email]: "edit" } });
  server.bot = { ...server.bot, access: { everyone: "none", people: { [BOB.email]: "edit", [EVE.email]: "chat" } } };
  await act(async () => dispatch({ type: "botPatched", bot: server.bot }));
  expect(rows()).toEqual({ everyone: "No access", ada: "Owner", bob: "Can edit", eve: "Can use" });
  await choose("bob", "chat");
  expect(saved()).toEqual({ everyone: "none", people: { [BOB.email]: "chat", [EVE.email]: "chat" } });
});

it("with everyone in, lists only who can do more, and forgets nobody", async () => {
  await open({ access: { everyone: "none", people: { [BOB.email]: "chat", [DAN.email]: "edit" } } });
  await choose("everyone", "chat");
  expect(rows()).toEqual({ everyone: "Can use", ada: "Owner", dan: "Can edit" });
  expect(saved()).toEqual({ everyone: "chat", people: { [BOB.email]: "chat", [DAN.email]: "edit" } });
  await type("eve");
  await press("Enter");
  expect(rows(), "someone just added can still be given more").toEqual({ everyone: "Can use", ada: "Owner", eve: "Can use", dan: "Can edit" });
  await choose("eve", "edit");
  await choose("everyone", "edit");
  expect(document.querySelector("input"), "nobody is left to add").toBeNull();
  await choose("everyone", "none");
  expect(rows()).toEqual({ everyone: "No access", ada: "Owner", bob: "Can use", dan: "Can edit", eve: "Can edit" });
});

it("asks once before it makes someone the owner, and keeps the last one as Can edit", async () => {
  await open({ access: { everyone: "none", people: { [BOB.email]: "chat" } } });
  await choose("bob", "owner");
  expect(document.querySelector("h2")?.textContent).toBe("Make Bob the owner?");
  expect(document.querySelector("[data-share-sheet]")?.textContent).toContain("questions, approvals and automation reports will go to Bob.");
  await act(async () => button("Cancel").click());
  expect(server.calls).toEqual([]);
  expect(onClose).not.toHaveBeenCalled();
  await choose("bob", "owner");
  await act(async () => button("Make owner").click());
  expect(server.calls).toEqual([{ path: "/api/bots/payroll/reports-to", body: { email: BOB.email } }]);
  expect(rows()).toEqual({ everyone: "No access", bob: "Owner", ada: "Admin" });
});

it("offers the owner's place only to whoever may hand it on, and shows an admin as one", async () => {
  viewAs(DAN);
  await open({ access: { everyone: "none", people: { [OLIVE.email]: "chat", [BOB.email]: "chat", [DAN.email]: "edit", "@old.test": "chat" } } });
  expect(rows()).toMatchObject({ olive: "Admin", dan: "Can edit", "@old.test": "Can use" });
  await openMenu("bob");
  expect(choices()).toEqual(["chat", "edit", "remove"]);
});

it("puts the row back when a save fails, and tries again", async () => {
  await open({ access: { everyone: "none", people: { [BOB.email]: "chat" } } });
  server.refuse = new Error("Failed to fetch");
  await choose("bob", "remove");
  expect(rows()).toMatchObject({ bob: "Can use" });
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("That did not save. Try again");
  server.refuse = null;
  await act(async () => button("Try again").click());
  expect(rows()).toEqual({ everyone: "No access", ada: "Owner" });
  expect(document.querySelector('[role="alert"]')).toBeNull();
  server.refuse = Object.assign(new Error("Eve isn't in this team."), { status: 400 });
  await type("eve");
  await press("Enter");
  expect(document.querySelector('[role="alert"]')?.textContent, "a refusal says why, and is not tried again").toBe("Eve isn't in this team.");
});

it("shows the department a bot is with, moved only by an admin or its Lead", async () => {
  const members = { Support: [{ id: "1", name: "Bob", email: BOB.email }, { id: "2", name: "Cara", email: CARA.email, lead: true }, { id: "3", name: "Gone", email: "gone@acme.test" }], Empty: [] };
  await open({}, members);
  await type("s");
  expect(offered()).toEqual(["department:Support"]);
  expect(document.querySelector("[data-share-suggestion]")?.textContent).toBe("Support2 people");
  await press("Enter");
  expect(server.calls).toEqual([{ path: "/api/sidebar-sections?section=Support", body: { addBotIds: ["payroll"], removeBotIds: [] } }]);
  expect(rows()).toEqual({ everyone: "No access", ada: "Owner", "department:Support": "Can use" });
  await choose("everyone", "chat");
  expect(rows(), "its people are among everyone").toEqual({ everyone: "Can use", ada: "Owner" });
  await choose("everyone", "none");
  await act(async () => viewAs(DAN));
  expect(document.querySelector('[data-share-row="department:Support"] button')).toBeNull();
  await act(async () => viewAs(CARA));
  await choose("department:Support", "remove");
  expect(server.calls.at(-1)).toEqual({ path: "/api/sidebar-sections/bots?section=Support", body: { addBotIds: [], removeBotIds: ["payroll"] } });
  expect(rows()).toEqual({ everyone: "No access", ada: "Owner" });
});

it("where only admins open a bot to everyone, a member shares with people and can only take away", async () => {
  const held = { ...OPEN_TEAM_RULES, shareWithEveryone: "admins" as const }, members = { Support: [{ id: "1", name: "Bob", email: BOB.email }] };
  viewAs(BOB);
  await open({ createdBy: BOB.email }, members, held);
  expect(rows()).toEqual({ bob: "Owner" });
  await type("s");
  expect(offered()).toEqual([]);
  await type("eve");
  await press("Enter");
  expect(rows()).toEqual({ bob: "Owner", eve: "Can use" });
  await open({ access: { everyone: "chat", people: {} } }, members, held);
  await openMenu("everyone");
  expect(choices()).toEqual(["none", "chat"]);
  await act(async () => item("none").click());
  expect(rows(), "gone for good once it is closed").toEqual({ bob: "Owner" });
  await act(async () => viewAs(ADA));
  await open({}, members, held);
  await openMenu("everyone");
  expect(choices()).toEqual(["none", "chat", "edit"]);
});

it("answers the people asking for this bot, and only them", async () => {
  const ask = (id: string, botId: string, who: typeof EVE) => ({ id, kind: "ask", tab: "needs-you", at: 1, unread: false, text: "", from: { name: who.name },
    card: { requestId: `access-${id}`, requestType: "question", title: "", subtitle: "", options: ["Allow", "Not now"], fixedOptions: true, accessRequest: { botId, botName: "Payroll", email: who.email, name: who.name } } });
  setInboxView({ botId: "maus", threadId: "inbox", rows: [ask("1", "payroll", EVE), ask("2", "other", BOB), ask("3", "payroll", CARA)] } as unknown as InboxView);
  await open({ access: { everyone: "none", people: { [CARA.email]: "chat" } } });
  const asking = () => [...document.querySelectorAll<HTMLElement>("[data-access-ask]")].map((one) => one.dataset.accessAsk);
  expect(asking(), "not someone who can use it by now").toEqual([EVE.email]);
  const allow = button("Allow, Eve");
  expect(button("Not now, Eve")).toBeDefined();
  allow.focus();
  await act(async () => allow.click());
  expect(document.activeElement, "the button it took away leaves the sheet its keys").toBe(document.querySelector("[data-share-sheet]"));
  expect(heard()).toBe("Eve, Can use");
  expect(sent.find((action) => action.type === "decideRequest")).toMatchObject({ threadId: "inbox", requestId: "access-1", behavior: "answer", message: "Allow" });
  expect(asking()).toEqual([]);
});

it("closes for someone who may no longer share, and never opens on a person's own bot", async () => {
  await open({ yourAccess: "chat", access: undefined });
  expect(document.querySelector("[data-share-sheet]")).toBeNull();
  expect(onClose).toHaveBeenCalled();
  onClose.mockReset();
  await act(async () => root.unmount());
  root = createRoot(host);
  await open({ yourAccess: "edit", defaultBot: { person: ADA.email } });
  expect(document.querySelector("[data-share-sheet]")).toBeNull();
  expect(onClose).toHaveBeenCalled();
});

it("says once what it did for a person, and keeps the focus in the sheet when their row goes", async () => {
  await open({ access: { everyone: "none", people: { [DAN.email]: "edit" } } });
  expect(heard()).toBe("");
  await type("bob");
  await press("Enter");
  expect(heard()).toBe("Bob, Can use");
  await choose("bob", "edit");
  expect(heard()).toBe("Bob, Can edit");
  await choose("everyone", "chat");
  expect(heard()).toBe("Everyone in Acme, Can use");
  document.querySelector<HTMLElement>(`[data-share-row="${DAN.email}"] button`)!.focus();
  await choose("dan", "remove");
  expect(heard()).toBe("Dan, No access");
  expect(rows()).not.toHaveProperty("dan");
  expect(document.activeElement).toBe(document.querySelector("[data-share-sheet]"));
});
