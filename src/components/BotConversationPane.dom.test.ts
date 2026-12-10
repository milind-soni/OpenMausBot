// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const dispatch = vi.fn();
const saveFeature = vi.hoisted(() => vi.fn(() => Promise.resolve({ features: { botTwoPane: false } })));
const ownerOrAdmin = vi.hoisted(() => ({ value: true as boolean | null }));
const twoPane = vi.hoisted(() => ({ value: true }));
const fit = vi.hoisted(() => ({ value: true }));
vi.mock("@/state/store-select", async (importOriginal) => ({ ...await importOriginal<object>(), useStoreDispatch: () => dispatch }));
vi.mock("@/lib/use-feature", async (importOriginal) => ({ ...await importOriginal<object>(), saveFeature, useFeature: () => twoPane.value }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => ownerOrAdmin.value }));
vi.mock("@/lib/bot-conversations-pane", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/bot-conversations-pane")>();
  return { ...original, useConversationListFit: () => fit.value };
});

import { conversationsDismissed, setConversationsDismissed } from "@/lib/bot-conversations-pane";
import { BotConversationPane, ChatHeaderStart } from "./BotConversationPane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLElement, root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.body.innerHTML = ""; dispatch.mockClear(); saveFeature.mockClear(); onDismiss.mockClear(); localStorage.clear(); setConversationsDismissed(false); });
beforeEach(() => { ownerOrAdmin.value = true; twoPane.value = true; fit.value = true; });

const bot = {
  id: "bot", threadId: "open", name: "Bot", title: "", description: "", notifications: true, color: "green",
  unread: false, busy: false, messages: [], modelSelection: { instanceId: "fake", model: "test" },
  tasks: [
    { threadId: "open", title: "Quarter numbers", createdAt: 3 },
    { threadId: "other", title: "Launch plan", createdAt: 2 },
    { threadId: "old", title: "Archived", createdAt: 1, archivedAt: 5 },
  ],
} as unknown as Bot;

const onDismiss = vi.fn();
const draw = async (props: { blankChat?: boolean } = {}) => { await act(async () => { root.render(createElement(BotConversationPane, { bot, onDismiss, ...props })); }); };
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-sidebar-thread-row]")];

it("lists the bot's open conversations beside the chat, the one on screen marked", async () => {
  await draw();
  expect(host.querySelector("h2")?.textContent).toBe("Conversations");
  expect(rows().map((row) => row.dataset.sidebarThreadRow)).toEqual(["open", "other"]);
  expect(rows()[0]?.getAttribute("aria-current")).toBe("page");
});

it("moves the chat to a conversation picked in the list", async () => {
  await draw();
  await act(async () => { rows()[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "bot", threadId: "other" });
});

it("leaves the chat and any panel beside it alone when the conversation on screen is picked again", async () => {
  await draw();
  await act(async () => { rows()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(dispatch).not.toHaveBeenCalled();
});

it("leaves the blank chat for the conversation the bot still has open", async () => {
  await draw({ blankChat: true });
  expect(rows()[0]?.getAttribute("aria-current")).toBeNull();
  await act(async () => { rows()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "bot" });
  expect(dispatch).not.toHaveBeenCalledWith({ type: "switchTask", botId: "bot", threadId: "open" });
});

it("offers Open beside on each conversation in the list", async () => {
  await draw();
  await act(async () => { rows()[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 })); });
  expect([...document.querySelectorAll("[data-thread-overlay] button")].map((button) => button.textContent)).toContain("Open beside");
});

it("hides the list for good when its close is pressed, and says so when that could not be saved", async () => {
  await draw();
  const close = host.querySelector<HTMLButtonElement>("header button")!;
  expect(close.getAttribute("aria-label")).toBe("Hide conversations");
  await act(async () => { close.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(saveFeature).toHaveBeenCalledWith("botTwoPane", false);
  expect(dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { features: { botTwoPane: false } } });
  saveFeature.mockImplementationOnce(() => Promise.reject(new Error("offline")));
  await act(async () => { close.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(host.querySelector("[role=alert]")?.textContent).toBe("Couldn't save that. Check your connection and try again.");
});

it.each([false, null])("hands the list to the layout when the role is not an owner's or admin's (%s)", async (role) => {
  ownerOrAdmin.value = role;
  await draw();
  await act(async () => { host.querySelector<HTMLButtonElement>("header button")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(saveFeature).not.toHaveBeenCalled();
  expect(onDismiss).toHaveBeenCalledTimes(1);
});

it("offers a header button to bring back the dismissed conversation list when two-pane fits, and hides it again once clicked", async () => {
  const drawStart = async (props: { botId?: string; simple?: boolean; withChild?: boolean } = {}) => {
    await act(async () => {
      root.render(createElement(
        ChatHeaderStart,
        { botId: props.botId ?? "bot", simple: props.simple ?? true },
        props.withChild ? createElement("span", { "data-activity": "true" }) : undefined,
      ));
    });
  };
  await drawStart();
  expect(host.querySelector("[data-open-conversations]")).toBeNull();

  await act(async () => { setConversationsDismissed(true); });
  const btn = host.querySelector<HTMLButtonElement>("[data-open-conversations]")!;
  expect(btn).not.toBeNull();
  expect(btn.getAttribute("aria-label")).toBe("Show conversations");
  expect(btn.className).toContain("shadow-(--shadow-float)");

  await drawStart({ simple: false, withChild: true });
  expect(host.querySelector("[data-open-conversations]")?.className).not.toContain("shadow-(--shadow-float)");
  expect(host.querySelector("[data-activity]")).not.toBeNull();

  await drawStart({ botId: "cloud:local" });
  expect(host.querySelector("[data-open-conversations]")).toBeNull();

  twoPane.value = false;
  await drawStart();
  expect(host.querySelector("[data-open-conversations]")).toBeNull();

  twoPane.value = true;
  fit.value = false;
  await drawStart();
  expect(host.querySelector("[data-open-conversations]")).toBeNull();

  fit.value = true;
  await drawStart();
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-open-conversations]")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(conversationsDismissed()).toBe(false);
  expect(host.querySelector("[data-open-conversations]")).toBeNull();
});
