// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppState, Bot, Message, Task } from "@/state/store";

const sheets = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@/lib/team-sheets", async (original) => ({ ...await original<typeof import("@/lib/team-sheets")>(), openTeamSheet: sheets.open }));

const { ChatMenu } = await import("./ChatMenu");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");
const { setTeamChats } = await import("@/state/team-chats");

const ADA = "ada@acme.test";
const task = (threadId: string, at: number, extra: Partial<Task> = {}): Task => ({ threadId, title: threadId, createdAt: 1, updatedAt: at, private: true, ...extra } as Task);
const given = (threadId: string, at: number, extra: Partial<Task> = {}) => task(threadId, at, { private: undefined, shared: true, ...extra });
const main = (extra: Partial<Task> = {}) => task("main", 50, { private: undefined, sharedChat: true, title: "Shared chat", ...extra });
const bot = (tasks: Task[], extra: Partial<Bot> = {}): Bot => ({
  id: "triage", name: "Prod triage", threadId: tasks[0]!.threadId, mainThreadId: "main", title: "", description: "", color: "green", unread: false, notifications: true, messages: [],
  modelSelection: { instanceId: "test", model: "test" }, access: { everyone: "chat", people: {} }, yourAccess: "edit", tasks, ...extra,
} as Bot);
const ALONE = { access: { everyone: "none", people: {} } } as Partial<Bot>;

const dispatch = vi.fn();
let host: HTMLDivElement, root: Root;
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const pill = () => q("[data-chathead-pill]")!;
const sheet = () => q("[data-chat-menu]");
const conversations = () => [...document.querySelectorAll<HTMLElement>("[data-conversation]")];
const names = () => conversations().map((row) => row.textContent);
const actions = () => [...document.querySelectorAll<HTMLElement>("[data-menu-key]")].map((row) => row.textContent);
const inner = () => [...document.querySelectorAll<HTMLElement>('[role="menu"]:not([data-chat-menu]) [role="menuitem"]')];
const fire = (target: Element | null, event: Event) => act(async () => { target!.dispatchEvent(event); await Promise.resolve(); });
const click = (target: Element | null | undefined, detail = 1) => fire(target ?? null, new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
const rightClick = (target: Element | null | undefined) => fire(target ?? null, new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
const key = (name: string, shiftKey = false) => fire(document.activeElement, new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true }));
const draw = async (value: Bot, messages: Message[] = [], readers: string | null = null) => {
  const state = { ...initialState, connected: true, hydrated: true, bots: [value], selectedId: value.id } as unknown as AppState;
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(ChatMenu, { bot: value, messages, avatar: {} as never, readers }),
  })));
};
const sent = (type: string) => dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === type);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  setLocale("en");
  dispatch.mockReset();
  sheets.open.mockReset();
  setTeamChats({ teamId: "acme", member: false, opened: [], person: ADA, oneList: true });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTeamChats(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the menu", () => {
  const TWO = bot([task("Rollback", 90), task("Alerts", 80, { unread: true }), main()]);

  it("checks the one on screen and marks what is new", async () => {
    await draw(TWO);
    expect(sheet()).toBeNull();
    await click(pill());
    expect(names()).toEqual(["Rollback", "Alerts", "Shared chat"]);
    expect(conversations().map((row) => row.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(conversations().map((row) => row.querySelector('[role="img"]')?.getAttribute("aria-label") ?? null)).toEqual([null, "Unread", null]);
    expect(pill().getAttribute("aria-expanded")).toBe("true");
  });

  it("marks the name while another conversation that is for this person has something new, and not for one the whole team was given", async () => {
    await draw(bot([task("Rollback", 90, { unread: true }), main()]));
    expect(q("[data-pill-news]")).toBeNull();
    await draw(bot([task("Rollback", 90), given("Slack #ops", 95, { unread: true }), main()]));
    expect(q("[data-pill-news]")).toBeNull();
    for (const elsewhere of [main({ unread: true }), given("Budget", 95, { unread: true, sharedWith: { name: "Bob Chen" } })]) {
      await draw(bot([task("Rollback", 90), elsewhere]));
      expect(q("[data-pill-news]")).not.toBeNull();
      expect(pill().getAttribute("aria-label")).toContain("Unread");
    }
  });

  it("marks with people the conversations others read, and says beside the name who reads the one on screen", async () => {
    setTeamChats({ teamId: "acme", member: false, opened: ["Rollback"], person: ADA, oneList: true });
    await draw(bot([given("Rollback", 90), task("Alerts", 80), given("Release notes", 95), main()]), [], "Shared");
    expect(pill().textContent).toBe("Prod triageShared");
    await click(pill());
    expect(conversations().map((row) => [row.textContent, row.querySelector(".lucide-users") !== null])).toEqual([["Rollback", true], ["Alerts", false], ["Release notes", true], ["Shared chat", true]]);
  });

  it("ends inside the window, however short that is or becomes", async () => {
    vi.stubGlobal("innerHeight", 553);
    await draw(TWO);
    pill().getBoundingClientRect = () => ({ left: 100, width: 80, bottom: 52 }) as DOMRect;
    await click(pill());
    const end = () => Number.parseFloat(sheet()!.style.top) + Number.parseFloat(sheet()!.style.maxHeight);
    expect(end()).toBe(545);
    vi.stubGlobal("innerHeight", 390);
    await fire(window as never, new Event("resize"));
    expect(end()).toBe(382);
  });

  it("opens a conversation, and does nothing for the one already open", async () => {
    await draw(TWO);
    await click(pill());
    await click(conversations()[0]);
    expect(dispatch).not.toHaveBeenCalled();
    await click(pill());
    await click(conversations()[2]);
    expect(sent("switchTask")).toEqual([{ type: "switchTask", botId: "triage", threadId: "main" }]);
    expect(pill().getAttribute("aria-expanded")).toBe("false");
  });

  it("starts a new conversation and opens the bot's settings", async () => {
    await draw(TWO);
    await click(pill());
    expect(actions()).toEqual(["New conversation", "Bot settings"]);
    await click(q('[data-menu-key="new"]'));
    await click(pill());
    await click(q('[data-menu-key="about"]'));
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "newTask", botId: "triage" }, { type: "toggleSettings", open: true }]);
  });

  it("offers no new conversation while the one on screen is one", async () => {
    await draw(bot([task("New thread", 95, { createdAt: 95 }), task("Rollback", 90), main()]));
    await click(pill());
    expect(names()).toEqual(["New conversation", "Rollback", "Shared chat"]);
    expect(actions()).toEqual(["Bot settings"]);
  });

  it("shares the conversation on screen once something was said, for the person it is of", async () => {
    const said = { id: "m1", at: 1, role: "bot", kind: "text", text: "Dan is on call" } as Message;
    await draw(TWO, [said]);
    await click(pill());
    expect(actions()).toEqual(["New conversation", "Share conversation", "Bot settings"]);
    await click(q('[data-menu-key="share"]'));
    expect(sheets.open).toHaveBeenCalledWith({ kind: "conversation", botId: "triage", threadId: "Rollback" });
    for (const other of [{ ...TWO, threadId: "main" }, bot([given("Rollback", 90), main()]), bot([task("Rollback", 90), main()], ALONE)]) {
      await draw(other, [said]);
      await click(pill());
      expect(actions()).not.toContain("Share conversation");
      await click(pill());
    }
  });

  it("says About to someone who may only use the bot", async () => {
    await draw({ ...TWO, yourAccess: "chat", access: undefined });
    await click(pill());
    expect(actions()).toEqual(["New conversation", "About Prod triage"]);
  });

  it("has a pinned message only while one is pinned", async () => {
    const said = { id: "m1", at: 1, role: "bot", kind: "text", text: "Dan is on call" } as Message;
    await draw({ ...TWO, pinnedMessageId: "m1" } as Bot, [said]);
    await click(pill());
    expect(actions()).toEqual(["Pinned message", "New conversation", "Share conversation", "Bot settings"]);
    await click(q('[data-menu-key="pin"]'));
    expect(sent("focusMessage")).toEqual([{ type: "focusMessage", threadId: "Rollback", messageId: "m1" }]);
  });

  it("is a plain button for someone who may only look at the bot and has one chat with it", async () => {
    await draw(bot([main()], { yourAccess: "view", access: undefined }), [], "Shared chat");
    expect(pill().hasAttribute("aria-haspopup")).toBe(false);
    expect(pill().getAttribute("aria-label")).toBe("About Prod triage, Shared chat");
    await click(pill());
    expect(sheet()).toBeNull();
    expect(sent("toggleSettings")).toEqual([{ type: "toggleSettings", open: true }]);
  });

  it("goes by the arrow keys and gives focus back on Escape", async () => {
    await draw(TWO);
    pill().focus();
    await click(pill(), 0);
    expect(document.activeElement).toBe(conversations()[0]);
    await key("ArrowDown");
    expect(document.activeElement).toBe(conversations()[1]);
    await key("End");
    expect(document.activeElement).toBe(q('[data-menu-key="about"]'));
    await key("Home");
    expect(document.activeElement).toBe(conversations()[0]);
    await key("Escape");
    expect(pill().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(pill());
  });
});

describe("a conversation's own actions", () => {
  const TWO = bot([task("Rollback", 90), task("Alerts", 80), main()]);
  const labels = () => inner().map((item) => item.textContent);

  it("offers Rename and Delete by right click and Shift+F10, and nothing on the shared chat", async () => {
    await draw(TWO);
    await click(pill(), 0);
    await rightClick(conversations()[2]);
    expect(labels()).toEqual([]);
    await rightClick(conversations()[1]);
    expect(labels()).toEqual(["Rename", "Delete"]);
    await key("Escape");
    await act(async () => conversations()[0]!.focus());
    await key("F10", true);
    expect(labels()).toEqual(["Rename", "Delete"]);
    expect(sheet()).not.toBeNull();
  });

  it("offers them after a long press, which opens nothing else", async () => {
    vi.useFakeTimers();
    await draw(TWO);
    await click(pill());
    const row = conversations()[1]!;
    await fire(row, new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", clientX: 5, clientY: 5 }));
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(labels()).toEqual(["Rename", "Delete"]);
    await fire(row, new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
    await click(row);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not take a scroll for a long press", async () => {
    vi.useFakeTimers();
    await draw(TWO);
    await click(pill());
    const row = conversations()[1]!;
    await fire(row, new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", clientX: 5, clientY: 5 }));
    await fire(row, new PointerEvent("pointermove", { bubbles: true, pointerType: "touch", clientX: 5, clientY: 40 }));
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(labels()).toEqual([]);
  });

  it("renames in place, also when the menu is closed over the field", async () => {
    await draw(TWO);
    await click(pill());
    await rightClick(conversations()[1]);
    await click(inner()[0]);
    const field = sheet()!.querySelector("input")!;
    expect(field.value).toBe("Alerts");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Overnight alerts");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(pill());
    expect(sent("renameTask")).toEqual([{ type: "renameTask", botId: "triage", threadId: "Alerts", title: "Overnight alerts" }]);
  });

  const confirmDelete = async (row: number) => {
    await click(pill());
    await rightClick(conversations()[row]);
    await click(inner().find((item) => item.textContent === "Delete"));
    expect(sent("deleteTask")).toEqual([]);
    expect(q('[role="alertdialog"], [role="dialog"]')?.textContent).toContain("Delete this conversation?");
    await click([...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find((button) => button.textContent === "Delete"));
  };

  it("deletes after asking, and leaves the open conversation before deleting it", async () => {
    await draw(TWO);
    await confirmDelete(0);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "switchTask", botId: "triage", threadId: "Alerts" },
      { type: "deleteTask", botId: "triage", threadId: "Rollback" },
    ]);
  });

  it("stays where it is when another conversation is deleted", async () => {
    await draw(TWO);
    await confirmDelete(1);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "deleteTask", botId: "triage", threadId: "Alerts" }]);
  });

  it("does not offer to delete the main chat, a working one or the last one", async () => {
    await draw(bot([task("mine", 90, { activity: "working" }), main()], ALONE));
    await click(pill());
    await rightClick(conversations()[0]);
    expect(labels()).not.toContain("Delete");
    await key("Escape");
    await draw(bot([task("mine", 90), main()]));
    await rightClick(conversations()[0]);
    expect(labels()).toEqual(["Rename"]);
  });
});
