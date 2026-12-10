// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn(() => Promise.resolve({})));
vi.mock("./api", () => ({ api }));
vi.mock("./message-history", async (importOriginal) => ({
  ...await importOriginal<object>(),
  threadPagesNewestFirst: () => (async function* () {})(),
}));

import { besideAfterSwitch, focusComposerAfterSwitchFailed, reduceForkPanel, runForkEffect } from "./fork-panel";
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

it("reloads a failed beside panel instead of treating it as a healthy duplicate", () => {
  const opened = reduceForkPanel(state(), { ...openBesideAction("bot", "other"), loadId: "first" });
  const failed = reduceForkPanel(opened, { type: "forkPanelLoadFailed", threadId: "other", loadId: "first" });
  expect(failed.forkPanel).toMatchObject({ loadFailed: true, loading: false, beside: true });

  const retry = { ...openBesideAction("bot", "other"), loadId: "second" };
  const retrying = reduceForkPanel(failed, retry);
  expect(retrying.forkPanel).toMatchObject({ threadId: "other", loadId: "second", loading: true, loadFailed: false, beside: true });
  runForkEffect(retry, vi.fn(), vi.fn(), vi.fn(), retrying);
  expect(api).toHaveBeenCalledWith("/api/bots/bot/read", { method: "POST", body: JSON.stringify({ threadId: "other" }) });

  api.mockClear();
  runForkEffect(openBesideAction("bot", "other"), vi.fn(), vi.fn(), vi.fn(), failed);
  expect(api).toHaveBeenCalledWith("/api/bots/bot/read", { method: "POST", body: JSON.stringify({ threadId: "other" }) });
});

it("closes a conflicting beside panel when switching main fails, while keeping non-conflicting and fork panels", () => {
  const switching = reducer(state(), { type: "switchTask", botId: "bot", threadId: "other" });
  const withMainBeside = reduceForkPanel(switching, openBesideAction("bot", "open"));
  expect(withMainBeside.forkPanel).toMatchObject({ kind: "bot", ownerId: "bot", threadId: "open", beside: true });

  const staleFail = reducer(withMainBeside, { type: "switchTaskFailed", botId: "bot", threadId: "third" });
  expect(staleFail.bots[0]?.switchingTo).toBe("other");
  expect(staleFail.forkPanel).toBe(withMainBeside.forkPanel);

  const failed = reducer(withMainBeside, { type: "switchTaskFailed", botId: "bot", threadId: "other" });
  expect(failed.bots[0]?.switchingTo).toBeUndefined();
  expect(failed.forkPanel).toBeNull();

  const chat = composer("div"), side = composer("aside", "open");
  side.querySelector("textarea")!.focus();
  focusComposerAfterSwitchFailed(withMainBeside, failed);
  expect(document.activeElement).toBe(chat.querySelector("textarea"));

  const withThirdBeside = reduceForkPanel(switching, openBesideAction("bot", "third"));
  const kept = reducer(withThirdBeside, { type: "switchTaskFailed", botId: "bot", threadId: "other" });
  expect(kept.forkPanel).toBe(withThirdBeside.forkPanel);
  focusComposerAfterSwitchFailed(withThirdBeside, kept);
  expect(document.activeElement).toBe(chat.querySelector("textarea"));

  const withFork = reduceForkPanel(switching, { type: "openForkPanel", kind: "bot", ownerId: "bot", threadId: "open" });
  expect(reducer(withFork, { type: "switchTaskFailed", botId: "bot", threadId: "other" }).forkPanel).toBe(withFork.forkPanel);

  const succeeded = reducer(withMainBeside, { type: "taskSwitched", bot: { id: "bot", threadId: "other", messages: [], tasks: [{ threadId: "open" }, { threadId: "other" }] } as never });
  expect(succeeded.bots[0]?.threadId).toBe("other");
  expect(succeeded.forkPanel).toMatchObject({ kind: "bot", ownerId: "bot", threadId: "open", beside: true });
});
