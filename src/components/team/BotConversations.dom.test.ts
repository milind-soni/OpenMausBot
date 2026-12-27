// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AppState, Bot, Task } from "@/state/store";

const { BotConversations } = await import("./BotConversations");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");
const { setTeamChats } = await import("@/state/team-chats");

const task = (threadId: string, at: number, extra: Partial<Task> = {}): Task => ({ threadId, title: threadId, createdAt: 1, updatedAt: at, private: true, ...extra } as Task);
const main = (extra: Partial<Task> = {}) => task("main", 50, { private: undefined, sharedChat: true, title: "Shared chat", ...extra });
const many = (count: number) => Array.from({ length: count }, (_, index) => task(`c${index + 1}`, (index + 1) * 10));
const bot = (tasks: Task[], extra: Partial<Bot> = {}): Bot => ({
  id: "triage", name: "Prod triage", threadId: tasks[0]!.threadId, mainThreadId: "main", title: "", description: "", color: "green", unread: false, notifications: true, messages: [],
  modelSelection: { instanceId: "test", model: "test" }, access: { everyone: "chat", people: {} }, yourAccess: "edit", tasks, ...extra,
} as Bot);
const ALONE = { access: { everyone: "none", people: {} } } as Partial<Bot>;

const dispatch = vi.fn();
let host: HTMLDivElement, root: Root;
const listed = () => [...host.querySelectorAll<HTMLElement>("[data-conversation]")];
const search = () => host.querySelector<HTMLInputElement>('input[type="search"]');
const fire = (target: Element, event: Event) => act(async () => { target.dispatchEvent(event); });
const draw = (value: Bot) => act(async () => root.render(createElement(BotEditorStore, {
  value: { state: { ...initialState, bots: [value], selectedId: value.id } as unknown as AppState, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
  children: createElement(BotConversations, { bot: value }),
})));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  dispatch.mockReset();
  setTeamChats({ teamId: "acme", member: false, opened: [], person: "ada@acme.test", oneList: true });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTeamChats(null);
  vi.unstubAllGlobals();
});

it("calls the main chat of a bot nobody shares the main conversation, and marks the ones others read", async () => {
  await draw(bot([task("mine", 90), main()], ALONE));
  expect(listed().map((row) => row.title)).toEqual(["mine", "Main conversation"]);
  expect(host.querySelector(".lucide-users")).toBeNull();
  await draw(bot([task("mine", 90), task("theirs", 80, { private: undefined, shared: true }), main()]));
  expect(listed().map((row) => [row.title, row.querySelector(".lucide-users") !== null])).toEqual([["mine", false], ["theirs", true], ["Shared chat", true]]);
  expect(host.textContent).not.toMatch(/thread/i);
});

it("searches only a list longer than ten", async () => {
  await draw(bot(many(10), ALONE));
  expect(search()).toBeNull();
  await draw(bot(many(12), ALONE));
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search()!, "C12");
  await fire(search()!, new Event("input", { bubbles: true }));
  expect(listed().map((row) => row.title)).toEqual(["c12"]);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search()!, "nope");
  await fire(search()!, new Event("input", { bubbles: true }));
  expect(listed()).toHaveLength(0);
  expect(host.textContent).toContain("nope");
  await fire(search()!, new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(listed()).toHaveLength(12);
});

it("opens the one that is pressed, and marks the one on screen", async () => {
  await draw(bot([task("a", 90), task("b", 80)], ALONE));
  expect(listed().map((row) => row.getAttribute("aria-current"))).toEqual(["true", null]);
  await fire(listed()[0]!, new MouseEvent("click", { bubbles: true }));
  expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "switchTask" }));
  await fire(listed()[1]!, new MouseEvent("click", { bubbles: true }));
  expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "triage", threadId: "b" });
});
