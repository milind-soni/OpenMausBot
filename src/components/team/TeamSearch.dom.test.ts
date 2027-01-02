// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SearchHit } from "@/lib/search-hit";
import type { AppState, Bot, Group, Task } from "@/state/store";

const ADA = "ada@acme.test", BOB = "bob@acme.test";
const found = vi.hoisted(() => ({ hits: [] as SearchHit[], failed: false, asked: vi.fn(), landed: vi.fn(async () => {}), retry: vi.fn() }));
vi.mock("@/lib/default-bot", async (original) => ({ ...await original<typeof import("@/lib/default-bot")>(), useViewerEmail: () => ADA }));
vi.mock("@/hooks/use-message-search", () => ({
  useMessageSearch: (query: string) => { found.asked(query); return { hits: query ? found.hits : [], loading: false, failed: Boolean(query) && found.failed, retry: found.retry }; },
}));
vi.mock("@/lib/focus-message", async (original) => ({ ...await original<typeof import("@/lib/focus-message")>(), landOnSearchHit: found.landed }));
const popout = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/chat-popout", async (original) => ({ ...await original<typeof import("@/lib/chat-popout")>(), popoutAddress: () => popout.on }));

const { TeamSearch } = await import("./TeamSearch");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");
const { setDirectChats } = await import("@/state/direct-chats");
const { setTeamChats } = await import("@/state/team-chats");
const { setTeamPeople } = await import("@/state/team-people");
const { openTeamSheet, useTeamSheet } = await import("@/lib/team-sheets");

const task = (threadId: string, at: number, extra: Partial<Task> = {}): Task => ({ threadId, title: threadId, createdAt: 1, updatedAt: at, private: true, ...extra } as Task);
const bot = (id: string, name: string, tasks: Task[], extra: Partial<Bot> = {}): Bot => ({
  id, name, threadId: tasks[0]!.threadId, title: "", description: "", color: "green", unread: false, notifications: true, messages: [], modelSelection: { instanceId: "test", model: "test" },
  access: { everyone: "chat", people: {} }, yourAccess: "edit", tasks, ...extra,
} as Bot);
const MAUS = bot("maus", "MausBot", [task("maus-t", 1)], { defaultBot: { person: ADA }, access: undefined });
const TRIAGE = bot("triage", "Prod triage", [task("mine", 90, { title: "Checkout 502s" })], { title: "Triages incidents" });
const LAUNCH = { id: "launch", name: "Launch week", threadId: "launch-t", memberIds: [], createdAt: 40, messages: [], unread: false, description: "Dates", tasks: [], defaultResponder: { kind: "everyone" }, bulletin: "" } as unknown as Group;
const HIT: SearchHit = { botId: "triage", name: "Prod triage", threadId: "mine", messageId: "m1", role: "bot", kind: "text", at: 1, snippet: "I drafted a rollback", matchStart: 12, matchLength: 8, onActivePath: true };

const dispatch = vi.fn(), onClose = vi.fn();
let host: HTMLDivElement, root: Root, sheet: ReturnType<typeof useTeamSheet> = null;
const Sheet = () => { sheet = useTeamSheet(); return null; };
const field = () => document.querySelector<HTMLInputElement>("[data-team-search] input")!;
const options = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];
/** Each result's words, its face left out. */
const words = () => options().map((row) => [...row.children[1]!.children].map((part) => part.textContent).join(" | "));
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (name: string) => act(async () => { field().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const draw = async (over: Partial<AppState> = {}) => {
  const state = { ...initialState, connected: true, hydrated: true, config: { cloudHome: true, team: { id: "acme", name: "Acme", role: "admin" }, features: { teamLayout: true } },
    bots: [TRIAGE, MAUS], groups: [LAUNCH], selectedId: "maus", activeView: "chat", ...over } as unknown as AppState;
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: [createElement(TeamSearch, { key: "search", onClose }), createElement(Sheet, { key: "sheet" })],
  })));
};
const people = (admin: boolean) => {
  const me = { email: ADA, name: "Ada Reyes", role: admin ? "admin" : "member", you: true };
  setTeamPeople({ people: [me, { email: BOB, name: "Bob Chen", role: "member" }, { email: "cara@acme.test", name: "Cara Novak", role: "member" }], me, admin, needsYou: [] } as never);
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  Element.prototype.scrollIntoView ??= () => {};
  localStorage.clear();
  setLocale("en");
  found.hits = [];
  found.failed = false;
  for (const fn of [dispatch, onClose, found.asked, found.landed, found.retry]) fn.mockClear();
  setTeamChats({ teamId: "acme", member: false, opened: ["mine"], person: ADA, oneList: true });
  people(true);
  setDirectChats([{ email: BOB, at: 60, unread: false, last: { text: "Pricing is out", mine: false } }]);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  openTeamSheet(null);
  setTeamChats(null);
  setTeamPeople(null);
  setDirectChats([]);
  vi.unstubAllGlobals();
});

describe("searching a team", () => {
  it("starts with the newest chats other than the open one, then the people not written to yet", async () => {
    await draw();
    expect(document.activeElement).toBe(field());
    expect(words()).toEqual(["Prod triage | Triages incidents", "Bob Chen | bob@acme.test", "Launch week | Dates", "Cara Novak | cara@acme.test"]);
  });

  it("offers no person in a chat's own window, which has no direct messages to open one beside", async () => {
    popout.on = true;
    try {
      await draw();
      expect(words()).toEqual(["Prod triage | Triages incidents", "Launch week | Dates"]);
      await type("bob");
      expect(words()).toEqual([]);
      await type("cara");
      expect(words()).toEqual([]);
    } finally { popout.on = false; }
  });

  it("opens the first result with Enter, the next with the arrow, and closes", async () => {
    await draw();
    await key("ArrowDown");
    expect(options().map((row) => row.getAttribute("aria-selected"))).toEqual(["false", "true", "false", "false"]);
    await key("Enter");
    expect(dispatch).toHaveBeenCalledWith({ type: "showDirect", peer: BOB });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes with Escape, whatever is typed", async () => {
    await draw();
    await type("bob");
    await key("Escape");
    expect(onClose).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not know the Chief a new place starts with until someone has written to it", async () => {
    const chief = (at: number) => bot("chief", "Seedling", [task("chief-t", at, { private: undefined })], { chiefOfStaff: true });
    await draw({ bots: [TRIAGE, MAUS, chief(1)] });
    await type("seed");
    expect(words()).toEqual([]);
    await draw({ bots: [TRIAGE, MAUS, chief(9)] });
    expect(words()).toHaveLength(1);
  });

  it("leaves the apps page for a chat, not for the apps page itself", async () => {
    await draw({ pluginsOpen: true });
    await type("bob");
    await key("Enter");
    expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual(["togglePlugins", "showDirect"]);
    dispatch.mockClear();
    await type("apps");
    await key("Enter");
    expect(dispatch.mock.calls).toEqual([[{ type: "togglePlugins", open: true }]]);
  });

  it("finds a conversation by its title and opens it with its bot", async () => {
    await draw();
    await type("checkout");
    expect(words()).toEqual(["Checkout 502s | With Prod triage"]);
    await key("Enter");
    expect(dispatch.mock.calls.flat()).toContainEqual(expect.objectContaining({ type: "select", id: "triage" }));
  });

  it("asks for messages from two letters on and opens the one picked", async () => {
    found.hits = [HIT];
    await draw();
    await type("r");
    expect(found.asked).toHaveBeenLastCalledWith("");
    await type("rollback");
    expect(found.asked).toHaveBeenLastCalledWith("rollback");
    expect(words()).toEqual(["Prod triage · Checkout 502s | I drafted a rollback"]);
    expect(document.querySelector("mark")?.textContent).toBe("rollback");
    await act(async () => { options()[0]!.click(); });
    expect(found.landed).toHaveBeenCalledWith(HIT, expect.anything(), dispatch, false);
  });

  it("offers the Team page to an admin only, and the archived bots only when there are some to bring back", async () => {
    await draw();
    for (const said of ["team", "budget", "roles"]) {
      await type(said);
      expect(words(), said).toContain("Team");
    }
    await type("team");
    people(false);
    await draw();
    expect(words()).not.toContain("Team");
    await type("archived");
    expect(words()).toEqual([]);
    const archived = (yourAccess: Bot["yourAccess"]) => draw({ bots: [TRIAGE, MAUS, bot("old", "Old bot", [task("old-t", 1)], { hidden: true, yourAccess })] });
    await archived("chat");
    expect(words()).toEqual([]);
    await archived("edit");
    expect(words()).toEqual(["Archived bots"]);
    await key("Enter");
    expect(sheet).toEqual({ kind: "archived" });
  });

  it("finds a setting by the name of its row and opens Settings there", async () => {
    await draw();
    await type("language");
    expect(words()).toEqual(["Language | Settings › General"]);
    await key("Enter");
    expect(dispatch.mock.calls).toEqual([[{ type: "toggleAppSettings", open: true, section: "app", anchor: "typing" }]]);
    await type("appearance");
    expect(words()[0]).toBe("Appearance | Settings");
  });

  it("keeps settings that only fit by another word until enough is typed", async () => {
    await draw();
    await type("mut");
    expect(words()).toEqual([]);
    await type("mute");
    expect(words()).toEqual(["Notifications | Settings › General"]);
  });

  it("says when nothing matches, and offers another try when the search failed", async () => {
    await draw();
    await type("zzzz");
    expect(document.querySelector("[role=status]")?.textContent).toContain("zzzz");
    found.failed = true;
    await type("zzzy");
    const again = document.querySelector<HTMLButtonElement>("[role=status] button")!;
    await act(async () => { again.click(); });
    expect(found.retry).toHaveBeenCalledOnce();
  });
});

it("draws Cancel only on a phone, so Tab stays in the field elsewhere", async () => {
  await draw();
  const buttons = () => [...document.querySelectorAll<HTMLElement>("[data-team-search] button")].filter((one) => one.tabIndex >= 0).map((one) => one.textContent);
  expect(buttons()).toEqual([]);
  const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  await act(async () => { field().dispatchEvent(tab); });
  expect(tab.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(field());
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width: 767"), addEventListener() {}, removeEventListener() {} }));
  await act(async () => root.unmount());
  root = createRoot(host);
  await draw();
  expect(buttons()).toEqual(["Cancel"]);
});
