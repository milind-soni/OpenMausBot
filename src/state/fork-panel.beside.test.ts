// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn(() => Promise.resolve({})));
vi.mock("./api", () => ({ api }));
vi.mock("./message-history", async (importOriginal) => ({
  ...await importOriginal<object>(),
  threadPagesNewestFirst: () => (async function* () { /* no page */ })(),
}));

import { besideAfterSwitch, reduceForkPanel, runForkEffect } from "./fork-panel";
import { openBesideAction } from "./open-beside";
import { initialState, reducer, type AppState } from "./store";

const state = (patch: Record<string, unknown> = {}): AppState => ({
  ...initialState,
  activeView: "chat",
  selectedId: "bot",
  bots: [{ id: "bot", threadId: "open", messages: [], tasks: [{ threadId: "open", title: "Open" }, { threadId: "other", title: "Other" }] }],
  forkPanel: null,
  ...patch,
}) as unknown as AppState;

const composer = (tag: "div" | "aside", threadId?: string) => {
  const box = document.createElement(tag);
  if (threadId) box.dataset.threadPanel = threadId;
  box.innerHTML = '<div data-tour="composer"><textarea></textarea></div>';
  document.body.append(box);
  return box;
};

afterEach(() => { document.body.innerHTML = ""; api.mockClear(); });

it("opens one of the bot's existing conversations beside the chat", () => {
  const opened = reduceForkPanel(state(), openBesideAction("bot", "other"));
  expect(opened.forkPanel).toMatchObject({ kind: "bot", ownerId: "bot", threadId: "other", beside: true, loading: true });
});

it("opens no second copy of the conversation the chat shows, or of the one already beside it", () => {
  const chat = state();
  expect(reduceForkPanel(chat, openBesideAction("bot", "open"))).toBe(chat);
  const beside = reduceForkPanel(chat, openBesideAction("bot", "other"));
  expect(reduceForkPanel(beside, openBesideAction("bot", "other"))).toBe(beside);
});

it("keeps the conversation beside the chat while the chat moves to another of the bot's", () => {
  const beside = reduceForkPanel(state(), openBesideAction("bot", "other"));
  expect(reducer(beside, { type: "switchTask", botId: "bot", threadId: "third" }).forkPanel).toBe(beside.forkPanel);
  expect(reducer(beside, { type: "switchTask", botId: "bot", threadId: "other" }).forkPanel).toBeNull();
  expect(besideAfterSwitch(state({ forkPanel: { kind: "bot", ownerId: "bot", threadId: "fork", messages: [], loading: false, loadId: "", loadFailed: false } }), "bot", "third")).toBeNull();
});

it("puts the cursor in the conversation already on screen instead of loading a second copy", () => {
  const chat = composer("div"), side = composer("aside", "other");
  const open = state();
  runForkEffect(openBesideAction("bot", "open"), vi.fn(), vi.fn(), vi.fn(), open);
  expect(document.activeElement).toBe(chat.querySelector("textarea"));
  const beside = reduceForkPanel(open, openBesideAction("bot", "other"));
  runForkEffect(openBesideAction("bot", "other"), vi.fn(), vi.fn(), vi.fn(), beside);
  expect(document.activeElement).toBe(side.querySelector("textarea"));
  expect(api).not.toHaveBeenCalled();
});

it("reads and loads a conversation that opens beside the chat", () => {
  runForkEffect(openBesideAction("bot", "other"), vi.fn(), vi.fn(), vi.fn(), state());
  expect(api).toHaveBeenCalledWith("/api/bots/bot/read", { method: "POST", body: JSON.stringify({ threadId: "other" }) });
});

it("reads and loads a conversation the reducer has just opened beside the chat", () => {
  // The store reduces before it runs the effect, so the effect sees the panel its own action installed.
  const action = { ...openBesideAction("bot", "other"), loadId: "load" };
  const installed = reduceForkPanel(state(), action);
  expect(installed.forkPanel).toMatchObject({ threadId: "other", loadId: "load", loading: true });
  runForkEffect(action, vi.fn(), vi.fn(), vi.fn(), installed);
  expect(api).toHaveBeenCalledWith("/api/bots/bot/read", { method: "POST", body: JSON.stringify({ threadId: "other" }) });
});

it("loads no second copy of the conversation the reducer left beside the chat", () => {
  const opened = reduceForkPanel(state(), { ...openBesideAction("bot", "other"), loadId: "first" });
  const again = { ...openBesideAction("bot", "other"), loadId: "second" };
  expect(reduceForkPanel(opened, again)).toBe(opened);
  runForkEffect(again, vi.fn(), vi.fn(), vi.fn(), opened);
  expect(api).not.toHaveBeenCalled();
});

it("opens the bot's stored conversation beside a blank new chat instead of focusing the blank composer", () => {
  const chat = composer("div");
  const blank = state({ newChat: { session: 1, botId: "bot", held: [] } });
  const action = { ...openBesideAction("bot", "open"), loadId: "blank-open" };
  const installed = reduceForkPanel(blank, action);
  expect(installed.forkPanel).toMatchObject({ threadId: "open", beside: true, loadId: "blank-open" });
  runForkEffect(action, vi.fn(), vi.fn(), vi.fn(), installed);
  expect(document.activeElement).not.toBe(chat.querySelector("textarea"));
  expect(api).toHaveBeenCalledWith("/api/bots/bot/read", { method: "POST", body: JSON.stringify({ threadId: "open" }) });
});
