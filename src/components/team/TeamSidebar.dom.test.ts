// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppState, Bot, Group, Message, Task } from "@/state/store";
import { OPEN_TEAM_RULES } from "../../../shared/team-rules";

const ADA = "ada@acme.test", BOB = "bob@acme.test";
const seen = vi.hoisted(() => ({ palette: vi.fn(), opened: vi.fn(), closed: vi.fn(), left: vi.fn(), drawn: [] as string[] }));
vi.mock("@/lib/default-bot", async (original) => ({ ...await original<typeof import("@/lib/default-bot")>(), useViewerEmail: () => ADA }));
vi.mock("@/lib/app-links", async (original) => ({ ...await original<typeof import("@/lib/app-links")>(), openExternalLink: seen.opened }));
vi.mock("../CommandPalette", () => ({ openCommandPalette: seen.palette }));
vi.mock("./BotFace", async (original) => {
  const { BotFace } = await original<typeof import("./BotFace")>();
  return { BotFace: (props: Parameters<typeof BotFace>[0]) => { seen.drawn.push(props.bot.name ?? ""); return BotFace(props); } };
});
vi.mock("@/lib/group-name", async (original) => {
  const real = await original<typeof import("@/lib/group-name")>();
  return { ...real, groupDisplayName: (group: Group) => { seen.drawn.push(group.name); return real.groupDisplayName(group); } };
});
vi.mock("../DesktopCapabilities", async (original) => ({
  ...await original<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: false, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));

const { TeamSidebar } = await import("./TeamSidebar");
const { BotEditorStore, initialState } = await import("@/state/store");
const { loadLocale, setLocale } = await import("@/lib/i18n");
const { setSidebarDensity } = await import("@/lib/sidebar-preferences");
const { setDirectChats } = await import("@/state/direct-chats");
const { currentInboxPanel, openInbox, setInboxView, closeInbox } = await import("@/state/inbox");
const { setTeamChats } = await import("@/state/team-chats");
const { setTeamPeople } = await import("@/state/team-people");
const { PHONE_LAYOUT } = await import("@/lib/use-media-query");

const say = (text: string, role: "user" | "bot" = "bot"): Message => ({ id: text, at: 1, role, kind: "text", text } as Message);
const task = (threadId: string, at: number, extra: Partial<Task> = {}): Task => ({ threadId, title: threadId, createdAt: 1, updatedAt: at, private: true, ...extra } as Task);
const bot = (id: string, name: string, tasks: Task[], extra: Partial<Bot> = {}): Bot => ({
  id, name, threadId: tasks[0]!.threadId, title: "", description: "", color: "green", unread: false, notifications: true, messages: [], modelSelection: { instanceId: "test", model: "test" },
  access: { everyone: "chat", people: {} }, yourAccess: "edit", tasks, ...extra,
} as Bot);
const MAUS = bot("maus", "MausBot", [task("maus-t", 1)], { defaultBot: { person: ADA }, messages: [say("Hi Ada!")], access: undefined });
const TRIAGE = bot("triage", "Prod triage", [task("mine", 90)], { messages: [say("Posted in #incidents.")] });
const HELPDESK = bot("helpdesk", "Helpdesk", [task("help", 1, { private: undefined, sharedChat: true })], { title: "IT questions" });
const LAUNCH = { id: "launch", name: "Launch week", threadId: "launch-t", memberIds: [], createdAt: 40, messages: [], unread: true, description: "Dates and owners", tasks: [], defaultResponder: { kind: "everyone" }, bulletin: "" } as unknown as Group;

const dispatch = vi.fn();
let host: HTMLDivElement, root: Root;
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
/** Each row's words, its face left out. */
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-team-row]")].map((row) => [...row.children].slice(1).map((part) => part.textContent).join(""));
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.textContent);
const press = (target: Element | null | undefined, type: "click" | "contextmenu" = "click") => act(async () => { target!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })); await Promise.resolve(); });
const draw = async (over: Partial<AppState> = {}, icons = false, shown = true, ready = true) => {
  const state = { ...initialState, connected: true, hydrated: true, config: { team: { id: "acme", name: "Acme", role: "admin" }, features: { teamLayout: true } },
    bots: [HELPDESK, TRIAGE, MAUS], groups: [LAUNCH], selectedId: "maus", ...over } as unknown as AppState;
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(TeamSidebar, { open: shown, ready, onClose: seen.closed, onLeave: seen.left, collapseToIcons: icons }),
  })));
};
const people = (admin: boolean, needsYou: unknown[] = []) => {
  const me = { email: ADA, name: "Ada Reyes", role: admin ? "admin" : "member", you: true };
  setTeamPeople({ people: [me, { email: BOB, name: "Bob Chen", role: "member", here: true }], me, admin, needsYou } as never);
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  localStorage.clear();
  setLocale("en");
  setSidebarDensity("comfortable");
  for (const fn of [dispatch, seen.palette, seen.opened, seen.closed, seen.left]) fn.mockReset();
  setTeamChats({ teamId: "acme", member: false, opened: ["mine"], person: ADA, oneList: true });
  people(true);
  setDirectChats([{ email: BOB, at: 60, unread: true, last: { text: "Pricing is out", mine: false } }]);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTeamChats(null);
  setTeamPeople(null);
  setDirectChats([]);
  setInboxView(null);
  closeInbox();
  vi.unstubAllGlobals();
});

describe("a team's list", () => {
  it("is one list with a line under each name", async () => {
    await draw();
    expect(rows()).toEqual(["MausBotHi Ada!", "Prod triagePosted in #incidents.", "Bob ChenPricing is outHere nowUnread", "Launch weekDates and ownersUnread", "Everyone", "HelpdeskIT questions"]);
    expect(q('[data-team-row][aria-current="page"]')?.dataset.sidebarBotRow).toBe("maus");
    expect(host.querySelectorAll("h2, h3, [data-section]")).toHaveLength(0);
  });

  it("draws a row again only for its own news", async () => {
    const bots = [HELPDESK, { ...TRIAGE, messages: [say("Rolled back.")] }, MAUS];
    await draw();
    seen.drawn.length = 0;
    await draw({ bots });
    expect(seen.drawn).toEqual(["Prod triage"]);
    expect(rows()).toContain("Prod triageRolled back.");
    await draw({ bots, groups: [{ ...LAUNCH, unread: false }] });
    expect(seen.drawn).toEqual(["Prod triage", "Launch week"]);
  });

  it("offers the other bots right after the bots, before what the team said without the person", async () => {
    const came = { ...MAUS, tasks: [task("maus-t", 80, { createdAt: 80 })] };
    const bots = ["A", "B", "C", "D", "E", "F", "G"].map((name) => bot(name, name, [task(`${name}-t`, 1, { private: undefined, sharedChat: true })]));
    await draw({ bots: [came, ...bots] });
    const more = q("[data-team-more]")!;
    expect(more.textContent).toBe("3 more");
    expect(more.previousElementSibling).toBe(q('[data-sidebar-bot-row="D"]'));
    expect(more.nextElementSibling).toBe(q('[data-sidebar-group-row="launch"]'));
    await press(more);
    expect(q("[data-team-more]")).toBeNull();
    expect(q('[data-sidebar-group-row="launch"]')!.previousElementSibling).toBe(q('[data-sidebar-bot-row="G"]'));
  });

  it("comes at once and whole, never a few rows first", async () => {
    await draw({}, false, true, false);
    expect(rows()).toEqual([]);
    expect(q('[aria-label="Acme"], [aria-label="Search"]')).not.toBeNull();
    await draw();
    expect(rows()).toHaveLength(6);
  });

  it("says a bot is paused in place of its last line", async () => {
    await draw({ config: { team: { id: "acme", name: "Acme", role: "admin" }, features: { teamLayout: true }, heldBots: ["triage"] } as unknown as AppState["config"], groups: [] });
    expect(rows()).toContain("Prod triagePaused");
    expect(rows()).toContain("HelpdeskIT questions");
  });

  it("keeps the dot on a group while a bot in it waits for an answer, read or not", async () => {
    const task = { threadId: "w", title: "w", createdAt: 1, activity: "waiting-on-you", working: true, busyBotId: "triage" };
    await draw({ groups: [{ ...LAUNCH, unread: false, tasks: [task] } as unknown as Group] });
    expect(q('[data-sidebar-group-row="launch"]')!.textContent).toMatch(/Unread$/);
  });

  it("quotes MausBot's first words as its chat says them", async () => {
    await draw({ bots: [{ ...MAUS, messages: [{ ...say("intro"), kind: "options", helperIntro: true, card: { title: "Set up", options: [] } } as unknown as Message] }], groups: [] });
    expect(rows()[0]).toBe("MausBotHi! I'm MausBot.");
  });

  it("opens a bot, a group chat and a person", async () => {
    await draw();
    await press(q('[data-sidebar-bot-row="triage"]'));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "switchTask", botId: "triage", threadId: "mine" }));
    await press(q('[data-sidebar-group-row="launch"]'));
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "launch" });
    await press(q(`[data-direct-email="${BOB}"]`));
    expect(dispatch).toHaveBeenLastCalledWith({ type: "showDirect", peer: BOB });
  });

  it("opens the person's own chat whatever is new in the shared one", async () => {
    const shared = task("triage-main", 95, { private: undefined, sharedChat: true, unread: true });
    await draw({ bots: [MAUS, { ...TRIAGE, threadId: "triage-main", tasks: [TRIAGE.tasks![0]!, shared] }], groups: [] });
    expect(q('[data-sidebar-bot-row="triage"]')?.textContent).not.toContain("Unread");
    await press(q('[data-sidebar-bot-row="triage"]'));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "switchTask", botId: "triage", threadId: "mine" }));
  });

  it("keeps the last line of the person's own chat while the shared one is open and after, as long as there is that chat", async () => {
    const shared = task("triage-main", 95, { private: undefined, sharedChat: true });
    const own = { ...TRIAGE, title: "Incidents", tasks: [TRIAGE.tasks![0]!, shared] }, other = { ...own, threadId: "triage-main", messages: [say("Said to everybody")] };
    const line = async (triage: Bot, selectedId: string) => { await draw({ bots: [MAUS, triage], groups: [], selectedId }); return q('[data-sidebar-bot-row="triage"]')!.textContent; };
    for (const [triage, selectedId] of [[own, "triage"], [other, "triage"], [other, "maus"]] as const) expect(await line(triage, selectedId)).toBe("Prod triagePosted in #incidents.");
    expect(await line({ ...other, tasks: [shared] }, "maus")).toBe("Prod triageIncidents");
  });

  it("says which conversation has something new when it is not the one on hand, and opens that one", async () => {
    const given = task("Rollback plan", 95, { private: undefined, shared: true, sharedWith: { name: "Bob Chen" }, unread: true });
    await draw({ bots: [MAUS, { ...TRIAGE, tasks: [TRIAGE.tasks![0]!, given] }], groups: [] });
    expect(q('[data-sidebar-bot-row="triage"]')?.textContent).toBe("Prod triageRollback planUnread");
    await press(q('[data-sidebar-bot-row="triage"]'));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "switchTask", botId: "triage", threadId: "Rollback plan" }));
  });

  it("opens the shared chat for someone who may only read the bot, and says so instead of quoting it", async () => {
    const shared = task("triage-main", 95, { private: undefined, sharedChat: true, unread: true });
    for (const threadId of ["triage-main", "mine"]) {
      await draw({ bots: [MAUS, { ...TRIAGE, threadId, yourAccess: "view", tasks: [shared] }], groups: [] });
      expect(q('[data-sidebar-bot-row="triage"]')?.textContent).toBe("Prod triageNew in the shared chatUnread");
    }
    await press(q('[data-sidebar-bot-row="triage"]'));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "switchTask", botId: "triage", threadId: "triage-main" }));
  });

  it("does not mark the conversation that is on screen", async () => {
    const triage = { ...TRIAGE, tasks: [{ ...TRIAGE.tasks![0]!, unread: true }] };
    await draw({ bots: [MAUS, triage], groups: [] });
    expect(q('[data-sidebar-bot-row="triage"]')?.textContent).toContain("Unread");
    await draw({ bots: [MAUS, triage], groups: [], selectedId: "triage" });
    expect(q('[data-sidebar-bot-row="triage"]')?.textContent).not.toContain("Unread");
  });

  it("says on MausBot's row what waits for the person, and a press opens that chat and nothing else", async () => {
    const maus = () => q('[data-sidebar-bot-row="maus"]')!;
    setTeamChats({ teamId: "acme", member: false, opened: ["mine", "maus-t"], person: ADA, oneList: true });
    people(true, [{ kind: "connection", id: "c", at: 2, app: "Linear", botIds: ["triage"], threadId: "mine", text: "401" }]);
    setInboxView({ threadId: "maus-t", rows: [{ id: "n", kind: "message", tab: "info", unread: true, at: 1, from: { name: "Bob" }, text: "Hello" }] } as never);
    await draw({ selectedId: "triage" });
    expect(maus().textContent).toContain("Linear needs a new sign-in");
    await act(async () => people(true, [{ kind: "connection", id: "c", at: 2, app: "Linear", botIds: ["triage"], threadId: "mine", text: "401" }, { kind: "signed-out", id: "s", at: 1, instanceId: "claude", botIds: ["triage"] }]));
    expect(maus().textContent).toContain("2 things need you");
    await press(maus());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "select", id: "maus" }));
    expect(currentInboxPanel().open).toBe(false);
  });

  it("does not say that news needs the person", async () => {
    setTeamChats({ teamId: "acme", member: false, opened: ["mine", "maus-t"], person: ADA, oneList: true });
    setInboxView({ threadId: "maus-t", rows: [{ id: "n", kind: "message", tab: "info", unread: true, at: 1, from: { name: "Bob" }, text: "Hello" }] } as never);
    await draw({ selectedId: "triage" });
    expect(q('[data-sidebar-bot-row="maus"]')!.textContent).toBe("MausBotHi Ada!");
  });

  it("is where the inbox opens, from its key or a notification", async () => {
    setTeamChats({ teamId: "acme", member: false, opened: ["mine", "maus-t"], person: ADA, oneList: true });
    setInboxView({ threadId: "maus-t", rows: [] } as never);
    await draw({ selectedId: "triage" });
    await act(async () => openInbox({ reading: "line" }));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "select", id: "maus" }));
    expect(currentInboxPanel().open).toBe(false);
    await act(async () => root.render(null));
    await act(async () => openInbox());
    expect(currentInboxPanel().open).toBe(true);
  });

  it("keeps the faces alone to the eye, and all of a row for a screen reader, when it is narrow", async () => {
    await draw();
    const wide = rows();
    await draw({}, true);
    expect(rows()).toEqual(wide);
    expect(q('[data-sidebar-bot-row="triage"]')?.getAttribute("aria-label")).toBeNull();
    expect(q('[data-sidebar-bot-row="triage"] > [title="Prod triage"]')?.getAttribute("aria-hidden")).toBe("true");
  });

  it("leaves Apps when a row is pressed", async () => {
    await draw({ pluginsOpen: true });
    expect(q("[aria-current]")).toBeNull();
    expect(q('[data-sidebar-nav="apps"]')?.getAttribute("aria-pressed")).toBe("true");
    await press(q('[data-sidebar-bot-row="triage"]'));
    expect(dispatch).toHaveBeenCalledWith({ type: "togglePlugins", open: false });
  });
});

describe("its menus", () => {
  it("offers a new bot and a group chat to everyone, and inviting to an admin", async () => {
    await draw();
    await press(q("[data-sidebar-top-buttons] button[aria-haspopup=menu]"));
    expect(items().slice(0, 2)).toEqual(["New bot", "New group chat"]);
    await press(document.querySelector('[role="menuitem"]'));
    expect(dispatch).toHaveBeenCalledWith({ type: "newBot" });
    await press(q("[data-sidebar-search]"));
    expect(seen.palette).toHaveBeenCalled();
  });

  it("leaves New bot out for a member where only admins make bots, and keeps it for an admin", async () => {
    const config = { team: { id: "acme", name: "Acme" }, features: { teamLayout: true }, teamRules: { ...OPEN_TEAM_RULES, makeBots: "admins" } } as unknown as AppState["config"];
    people(false);
    await draw({ config });
    await press(q("[data-sidebar-top-buttons] button[aria-haspopup=menu]"));
    expect(items()).toEqual(["New group chat"]);
    await act(async () => people(true));
    expect(items().slice(0, 2)).toEqual(["New bot", "New group chat"]);
  });

  it("puts a row's actions on its right click: all of them for an admin, only what they may do for a member", async () => {
    await draw();
    await press(q('[data-sidebar-bot-row="triage"]'), "contextmenu");
    expect(items()).toEqual(["Share", "Archive", "Delete bot"]);
    await press(document.body);
    people(false);
    setTeamChats({ teamId: "acme", member: true, opened: ["mine"], person: ADA, oneList: true });
    await draw({ bots: [MAUS, { ...TRIAGE, yourAccess: "chat", access: undefined }] });
    await press(q('[data-sidebar-bot-row="triage"]'), "contextmenu");
    expect(items()).toEqual([]);
  });

  it("says plainly what deleting takes with it, for a bot and for a group chat", async () => {
    await draw();
    const asks = async (row: string, action: string) => {
      await press(q(row), "contextmenu");
      await press([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === action)!);
      const dialog = document.querySelector<HTMLElement>('[role="alertdialog"], [role="dialog"]')!, words = dialog.textContent;
      await press([...dialog.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!);
      return words;
    };
    expect(await asks('[data-sidebar-bot-row="triage"]', "Delete bot")).toBe("Delete Prod triage?Its conversations, files, memory and automations will be gone for good.CancelDelete bot");
    expect(await asks('[data-sidebar-group-row="launch"]', "Delete group chat")).toContain("Delete Launch week?");
    expect(dispatch.mock.calls.flat().filter((action) => action.type.startsWith("delete"))).toEqual([]);
  });

  it("holds everything else under the person's name", async () => {
    await draw();
    await press(q("[data-sidebar-account]")!.closest("button"));
    const labels = items().join("|");
    for (const label of ["Team", "Automations", "Team files", "Settings", "Help"]) expect(labels).toContain(label);
    people(false);
    await draw();
    expect(items().some((label) => label === "Team")).toBe(false);
  });

  it("leaves the list for whatever is picked in it, and only closes it on Escape", async () => {
    await draw();
    for (const pick of ['[data-sidebar-bot-row="triage"]', '[data-sidebar-bot-row="maus"]', '[data-sidebar-group-row="launch"]', `[data-direct-email="${BOB}"]`, '[data-sidebar-nav="apps"]']) await press(q(pick));
    expect(seen.left).toHaveBeenCalledTimes(5);
    expect(seen.closed).not.toHaveBeenCalled();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(seen.closed).toHaveBeenCalledTimes(1);
  });

  it("takes no Tab stop while it is closed over a narrow window", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width: 767"), addEventListener() {}, removeEventListener() {} }));
    await draw({}, false, false);
    expect(q("[data-team-sidebar]")!.inert).toBe(true);
    await draw();
    expect(q("[data-team-sidebar]")!.inert).toBe(false);
  });

  it("stays when a window turns narrow and wide again, as the full list and as faces", async () => {
    let narrow = false;
    const turned = new Set<() => void>();
    vi.stubGlobal("matchMedia", (query: string) => ({ get matches() { return narrow && query === PHONE_LAYOUT; }, addEventListener: (_: string, listener: () => void) => turned.add(listener), removeEventListener: (_: string, listener: () => void) => turned.delete(listener) }));
    const turn = (to: boolean) => act(async () => { narrow = to; for (const listener of turned) listener(); });
    for (const density of ["comfortable", "icons"] as const) {
      setSidebarDensity(density);
      await draw();
      for (const to of [true, false]) {
        await turn(to);
        expect(rows(), `${density}, ${to ? "narrow" : "wide"}`).toHaveLength(6);
        expect(q("[data-sidebar-top-row]")!.textContent).toBe(to || density === "comfortable" ? "Acme" : "");
      }
    }
  });

  it("speaks a language picked in Settings, with nothing else changed", async () => {
    setDirectChats([{ email: BOB, at: 60, unread: false, last: { text: "On it", mine: true } }]);
    await draw();
    expect(q(`[data-direct-email="${BOB}"]`)!.textContent).toContain("You: On it");
    await act(async () => { await loadLocale("de"); });
    await draw();
    expect(q(`[data-direct-email="${BOB}"]`)!.textContent).toContain("Du: On it");
  });
});
