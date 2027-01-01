// @vitest-environment happy-dom
// Two admins share a team's bots, or change who is in a department, at the same time. Ada uses the app's dialogs, which
// still show it as it was when she opened them; Olive's changes reach the server from elsewhere. Both go through the
// server's own routes, and what counts is what is saved afterwards.
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RequestAuth } from "../../../server/request-auth.ts";
import { createBotAccessRoutes } from "../../../server/routes/bot-access.ts";
import { callRoute } from "../../../server/routes/call-route.ts";
import { createSidebarSectionRoutes } from "../../../server/routes/sidebar-sections.ts";
import { readDepartmentMembers, writeDepartmentMembers } from "../../../server/section-context.ts";
import type { BotRecord } from "../../../server/store.ts";
import type { BotAccess, BotAccessChange } from "../../../shared/bot-access";
import type { AppState, Bot } from "@/state/store";

/** `held`: what Ada's page sends reaches the server once this is over. */
const server = vi.hoisted(() => ({ held: Promise.resolve(), ask: async (_method: string, _path: string, _body: unknown): Promise<unknown> => ({}) }));
vi.mock("@/state/api", async (original) => ({
  ...await original<typeof import("@/state/api")>(),
  api: async (path: string, init?: RequestInit) => { await server.held; return server.ask(init?.method ?? "GET", path, JSON.parse(String(init?.body ?? "{}"))); },
}));

const { BotEditorStore, initialState } = await import("@/state/store");
const { setTeamPeople } = await import("@/state/team-people");
const { setLocale } = await import("@/lib/i18n");
const { ShareBotButton } = await import("./ShareBotButton");
const { AccessOverview } = await import("./AccessOverview");
const { TeamSettingsDialog } = await import("../TeamSettingsDialog");
const { DepartmentPeopleDialog } = await import("../DepartmentPeopleDialog");
await (await import("../lazy-screens")).ShareBotDialog.preload();

const person = (name: string, role = "member") => ({ email: `${name.toLowerCase()}@acme.test`, name, role });
const ADA = { ...person("Ada", "admin"), you: true as const };
const OLIVE = person("Olive", "admin"), PEOPLE = ["Bob", "Cara", "Dan", "Eve", "Fay"].map((name) => person(name));
const [BOB, CARA, DAN, EVE, FAY] = PEOPLE.map(({ email }) => email) as [string, string, string, string, string];
const SHARED: BotAccess = { everyone: "none", people: { [BOB]: "view", [CARA]: "chat", [FAY]: "view" } };
/** Olive takes Bob off, adds Dan and lets Cara edit. */
const OLIVES: BotAccessChange = { people: { [BOB]: null, [DAN]: "chat", [CARA]: "edit" } };

let host: HTMLDivElement, root: Root, bots: BotRecord[], state: AppState;
let shown: (bot: Bot) => ReactNode;
const olive = (change: BotAccessChange, id = "payroll") => server.ask("PATCH", `/api/bots/${id}/access`, change);
const accessNow = (id = "payroll") => bots.find((bot) => bot.id === id)!.access;
const draw = () => act(async () => root.render(createElement(BotEditorStore, {
  value: { state, dispatch: (action) => { if (action.type === "departmentMeta") state = { ...state, departmentMeta: action.departmentMeta }; }, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
  children: shown(state.bots[0]!),
})));
/** Ada's page hears of what changed on the server, as its stream tells it. */
const hears = async () => {
  state = { ...state, bots: bots.map((bot) => ({ ...bot, yourAccess: "edit", messages: [] }) as unknown as Bot), departmentMeta: { ...state.departmentMeta, members: { Finance: readDepartmentMembers("Finance") } } };
  await draw();
};
const open = async (component: typeof shown) => { shown = component; await hears(); };
const click = (selector: string) => act(async () => document.querySelector<HTMLElement>(selector)!.click());
const choose = async (label: string, key: string) => { await click(`button[aria-label="${label}"]`); await click(`[role="menu"] [data-menu-key="${key}"]`); };
const undo = () => click("[data-access-toast] button");
const said = () => document.querySelector("[data-access-toast]")?.textContent ?? null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  bots = ["payroll", "ledger"].map((id) => ({ id, name: id === "payroll" ? "Payroll" : "Ledger", threadId: id, createdBy: ADA.email, section: "Finance", access: structuredClone(SHARED) }) as unknown as BotRecord);
  const route = createBotAccessRoutes({
    team: { id: "team-1", name: "Acme" }, people: { has: (email: string) => email.endsWith("@acme.test") },
    store: { bot: (id: string) => bots.find((bot) => bot.id === id) ?? null, patchBot: (id: string, patch: Partial<BotRecord>) => Object.assign(bots.find((bot) => bot.id === id)!, patch), groups: [], sections: [] } as never,
    levelOf: () => "edit", wireBot: (bot) => bot as never, publicGroupState: () => null, broadcast: () => {}, sharingChange: () => () => {},
  });
  const sections = createSidebarSectionRoutes({
    store: { sections: ["Finance"] } as never, teamComputers: {} as never, maxBots: 100, assertTeamComputerChangeIdle: () => {}, wireBot: (bot) => bot as never,
    visibleFor: () => ({ everything: true, member: false, sections: (names) => [...names] }), mayManage: () => true, mayEditBot: () => true,
  });
  server.ask = async (method, path, body) => {
    if (path === "/api/team/people") return { people: [OLIVE, ...PEOPLE] };
    const answer = await callRoute(path.startsWith("/api/sidebar-sections") ? sections : route, { method, path, body, auth: { kind: "session" } as unknown as RequestAuth });
    if (answer.status !== 200) throw new Error(String(answer.body.error));
    return answer.body;
  };
  state = { ...initialState, config: { team: { id: "team-1", name: "Acme" } } as unknown as AppState["config"] };
  setTeamPeople({ people: [ADA, OLIVE, ...PEOPLE], me: ADA, admin: true, needsYou: [] });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  setTeamPeople(null);
  vi.unstubAllGlobals();
});

describe("a bot's Share dialog", () => {
  const openDialog = async () => {
    await open((bot) => createElement(ShareBotButton, { bot, className: "" }));
    await click("[data-share-bot-button]");
  };
  const add = async (email: string) => {
    await act(async () => document.querySelector<HTMLElement>('[data-share-bot] input[role="combobox"]')!.focus());
    await act(async () => { document.querySelector(`[data-share-suggestion="${email}"]`)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
  };

  it.each([
    ["adds someone", () => add(EVE), { everyone: "none", people: { [CARA]: "edit", [FAY]: "view", [DAN]: "chat", [EVE]: "chat" } }],
    ["takes someone off", () => choose("Fay's access", "remove"), { everyone: "none", people: { [CARA]: "edit", [DAN]: "chat" } }],
    ["opens it to everyone", () => choose("General access", "everyone"), { everyone: "chat", people: { [CARA]: "edit", [FAY]: "view", [DAN]: "chat" } }],
  ] as const)("%s, and whoever another admin took off, added or changed meanwhile stays so", async (_what, change, after) => {
    await openDialog();
    await olive(OLIVES);
    await change();
    expect(accessNow()).toEqual(after);
  });

  it("Undo puts back what this admin changed and leaves what another one did since", async () => {
    await openDialog();
    await choose("Fay's access", "remove");
    await olive(OLIVES);
    await undo();
    expect(accessNow()).toEqual({ everyone: "none", people: { [CARA]: "edit", [FAY]: "view", [DAN]: "chat" } });
    expect(said()).toBeNull();

    await hears();
    await choose("General access", "everyone");
    await olive({ people: { [FAY]: null } });
    await undo();
    expect(accessNow()).toEqual({ everyone: "none", people: { [CARA]: "edit", [DAN]: "chat" } });
  });

  it("Undo leaves a person another admin has changed since, and says it could not", async () => {
    await openDialog();
    await add(EVE);
    await olive({ people: { [EVE]: "edit" } });
    await hears();
    await undo();
    expect(accessNow()!.people[EVE]).toBe("edit");
    expect(said()).toBe("Couldn't undo that. Open Share to change it back.");
  });
});

describe("Settings, Bot access", () => {
  const openPerson = async (email: string) => {
    await open(() => createElement(AccessOverview));
    await click('[data-access-listing="person"]');
    await click(`[data-access-person="${email}"]`);
  };

  it("changes one person's level and leaves everyone another admin changed meanwhile, on Undo too", async () => {
    await openPerson(FAY);
    await olive(OLIVES);
    await choose("Fay’s access to Payroll", "edit");
    expect(accessNow()).toEqual({ everyone: "none", people: { [CARA]: "edit", [FAY]: "edit", [DAN]: "chat" } });
    await olive({ people: { [DAN]: null, [BOB]: "chat" } });
    await undo();
    expect(accessNow()).toEqual({ everyone: "none", people: { [CARA]: "edit", [FAY]: "view", [BOB]: "chat" } });
  });

  it("Undo does not bring back a person another admin took off since", async () => {
    await openPerson(CARA);
    await choose("Cara’s access to Payroll", "edit");
    await olive({ people: { [CARA]: null } });
    await hears();
    await undo();
    expect(accessNow()).toEqual({ everyone: "none", people: { [BOB]: "view", [FAY]: "view" } });
    expect(said()).toBe("Couldn't undo that. Open Share to change it back.");
  });

  it("the Share dialog opened from a bot's row, and its Undo, leave the others as they are", async () => {
    await open(() => createElement(AccessOverview));
    await click('[data-access-row="payroll"]');
    await olive(OLIVES);
    await choose("Fay's access", "remove");
    expect(accessNow()).toEqual({ everyone: "none", people: { [CARA]: "edit", [DAN]: "chat" } });
    await olive({ people: { [DAN]: null } });
    await undo();
    expect(accessNow()).toEqual({ everyone: "none", people: { [CARA]: "edit", [FAY]: "view" } });
  });
});

it("a department's settings change who can use its bots, and leave whoever another admin changed meanwhile", async () => {
  await open(() => createElement(TeamSettingsDialog, { team: "Finance", onClose: () => {} }));
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="tab"]')].at(-1)!.click());
  const pick = (index: number, value: string) => act(async () => {
    const field = document.querySelectorAll<HTMLSelectElement>('[data-testid="team-settings-dialog"] select')[index]!;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await pick(1, EVE);
  await olive(OLIVES);
  await olive({ everyone: "chat", people: { [FAY]: null } }, "ledger");
  await act(async () => [...document.querySelectorAll<HTMLElement>('[data-testid="team-settings-dialog"] button')].at(-1)!.click());
  await act(async () => {});
  expect(accessNow()).toEqual({ everyone: "none", people: { [CARA]: "edit", [FAY]: "view", [DAN]: "chat", [EVE]: "chat" } });
  expect(accessNow("ledger")).toEqual({ everyone: "chat", people: { [BOB]: "view", [CARA]: "chat", [EVE]: "chat" } });
});

describe("a department's people", () => {
  const listed = () => readDepartmentMembers("Finance").map((one) => `${one.name}${one.lead ? " *" : ""}${one.role ? `, ${one.role}` : ""}`);
  const member = (email: string, more: object = {}) => ({ name: PEOPLE.find((one) => one.email === email)!.name, email, ...more });
  /** What Olive leaves, saved whole as an older app does. */
  const olives = (people: object[]) => server.ask("PUT", "/api/sidebar-sections/members?section=Finance", { people });
  /** She takes Bob off, adds Dan and makes Cara a Lead. */
  const changes = () => olives([member(CARA, { lead: true }), member(FAY), member(DAN)]);
  const openPeople = async () => {
    writeDepartmentMembers("Finance", [member(BOB), member(CARA), member(FAY)]);
    await open(() => createElement(DepartmentPeopleDialog, { section: "Finance", onClose: () => {} }));
  };
  const field = async (selector: string, value: string) => {
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>(selector)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => document.querySelector(selector)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  };
  const pick = async (email: string, label: string) => {
    await click(`[data-person-row="${email}"] button`);
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.includes(label))!.click());
  };
  const title = async (email: string, words: string) => { await pick(email, "Set title"); await field("[data-person-title-field]", words); };

  it.each([
    ["adds someone", () => field("[data-people-add]", EVE), ["Cara *", "Fay", "Dan", "Eve"]],
    ["takes someone off", () => pick(FAY, "Remove from Finance"), ["Cara *", "Dan"]],
    ["makes someone a Lead", () => pick(FAY, "Make lead"), ["Cara *", "Fay *", "Dan"]],
    ["gives a Lead a title", () => title(CARA, "Books"), ["Cara *, Books", "Fay", "Dan"]],
    ["gives a title to someone taken off meanwhile", () => title(BOB, "Books"), ["Cara *", "Fay", "Dan"]],
  ] as const)("%s, and whoever another admin took off, added or changed meanwhile stays so", async (_what, change, after) => {
    await openPeople();
    await changes();
    await change();
    expect(listed()).toEqual(after);
  });

  it("shows and keeps what another admin did while a change of her own was being saved", async () => {
    await openPeople();
    let done!: () => void;
    server.held = new Promise((resolve) => { done = resolve; });
    await pick(FAY, "Make lead");
    await changes();
    await hears();
    const rows = () => [...document.querySelectorAll<HTMLElement>("[data-person-row]")].map((row) => `${row.dataset.personRow}${row.dataset.personLead ? " *" : ""}`);
    expect(rows()).toEqual([`${CARA} *`, `${FAY} *`, DAN]);
    await pick(DAN, "Make lead");
    await act(async () => done());
    await draw();
    expect(listed()).toEqual(["Cara *", "Fay *", "Dan *"]);
    expect(rows()).toEqual([`${CARA} *`, `${FAY} *`, `${DAN} *`]);
  });
});
