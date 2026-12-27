// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "../../shared/wire";

const server = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("./api", async (original) => ({ ...await original<typeof import("./api")>(), api: server.api }));

import { markCloudAsleep, markCloudResumed, resetCloudPowerForTests } from "@/lib/cloud-power";
import { createAppStore } from "./app-store";
import { useAwaitedChat } from "./awaited-chat";
import { initialState, reducer, type Action, type AppState, type Bot, type BotAnnouncement, type Message } from "./store";

const say = (id: string, at: number, parentId: string | null = null): Message => ({ id, at, parentId, role: "bot", kind: "text", text: id });
const task = (threadId: string) => ({ threadId, title: threadId, createdAt: 1 });
const { messages: _none, ...announced } = {
  id: "bot", threadId: "deleted", name: "Morning", title: "", description: "", notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "claude", model: "m" }, messages: [], tasks: [task("deleted"), task("kept"), task("other")],
} satisfies Bot;
/** The bot's frame once "deleted" was deleted on another device: without messages, as its own open conversation was "kept" before. */
const frame: BotAnnouncement = { ...announced, threadId: "kept", tasks: [task("kept"), task("other")] };
const page = { messages: [say("one", 1), say("two", 2, "one")], hasMore: true, activeLeafId: "two" };
const PATH = "/api/threads/kept/messages?limit=80";

let store: ReturnType<typeof createAppStore<AppState, Action, ServerFrame>>, root: Root;
const dispatch = (action: Action) => act(async () => { store.dispatch(action); });
const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const bot = () => store.getState().bots[0]!;
const shown = () => bot().messages.map((message) => message.id);
const paths = () => server.api.mock.calls.map(([path]) => path);
const turnsTo = (state: DocumentVisibilityState) => { vi.spyOn(document, "visibilityState", "get").mockReturnValue(state); document.dispatchEvent(new Event("visibilitychange")); };
function Page() {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  useAwaitedChat(state, store.getState, store.dispatch);
  return null;
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  server.api.mockReset();
  server.api.mockResolvedValue(page);
  store = createAppStore<AppState, Action, ServerFrame>(reducer, { ...initialState, hydrated: true, selectedId: "bot", activeView: "chat",
    bots: [{ ...announced, messages: [say("old", 1)] }, { ...announced, id: "second", threadId: "s", tasks: [task("s")], messages: [] }] });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Page)));
});
afterEach(async () => { await act(async () => root.unmount()); resetCloudPowerForTests(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("an open chat whose conversation was deleted on another device", () => {
  it("reads the messages of the one it moves to, once, with what was said there meanwhile", async () => {
    let answer!: (value: unknown) => void;
    server.api.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await dispatch({ type: "botPatched", bot: frame });
    expect(bot()).toMatchObject({ threadId: "kept", messages: [], awaitingThreadSnapshot: true });
    await later(300);
    await dispatch({ type: "messageAdded", threadId: "kept", message: say("three", 3, "two") });
    await dispatch({ type: "botPatched", bot: frame });
    answer(page);
    await later(0);
    expect(shown()).toEqual(["one", "two", "three"]);
    expect(bot()).toMatchObject({ threadId: "kept", hasMore: true, activeLeafId: "three", awaitingThreadSnapshot: false });
    await later(120_000);
    expect(server.api.mock.calls).toEqual([[PATH, { background: true, timeoutMs: 60_000 }]]);
  });

  it("reads nothing when the messages come by themselves, as they do where it was deleted", async () => {
    await dispatch({ type: "botPatched", bot: frame });
    await later(200);
    await dispatch({ type: "botPatched", bot: { ...frame, ...page } });
    await later(120_000);
    expect(shown()).toEqual(["one", "two"]);
    expect(server.api).not.toHaveBeenCalled();
  });

  it("reads again after a failure, waiting longer each time, and stops once it has them", async () => {
    server.api.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({});
    await dispatch({ type: "botPatched", bot: frame });
    await later(300);
    expect(server.api).toHaveBeenCalledTimes(1);
    await later(1_999);
    expect(server.api).toHaveBeenCalledTimes(1);
    await later(1);
    expect(server.api).toHaveBeenCalledTimes(2);
    expect(bot().awaitingThreadSnapshot).toBe(true);
    await later(5_000);
    expect(shown()).toEqual(["one", "two"]);
    await later(120_000);
    expect(server.api).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["the page shows again", () => turnsTo("hidden"), () => turnsTo("visible")],
    ["the Cloud wakes", () => markCloudAsleep(), () => markCloudResumed()],
  ])("reads again at once when %s, once each time, and its waits start short again", async (_name, leaves, returns) => {
    server.api.mockRejectedValue(new Error("offline"));
    await dispatch({ type: "botPatched", bot: frame });
    await later(300 + 2_000 + 5_000);
    for (const read of [3, 4]) {
      await act(async () => leaves());
      expect(server.api).toHaveBeenCalledTimes(read);
      await act(async () => returns());
      expect(server.api).toHaveBeenCalledTimes(read + 1);
    }
    await later(2_000);
    expect(server.api).toHaveBeenCalledTimes(6);
    await later(5_000);
    expect(server.api).toHaveBeenCalledTimes(7);
    await later(14_999);
    expect(server.api, "the 15 s that were left before are over").toHaveBeenCalledTimes(7);
    server.api.mockResolvedValue(page);
    await later(1);
    expect(shown()).toEqual(["one", "two"]);
    await act(async () => { leaves(); returns(); });
    await later(120_000);
    expect(server.api).toHaveBeenCalledTimes(8);
  });

  it.each([["before", {}], ["with", page]])("forgets the pinned message of the one it left, when the bot comes %s the messages", async (_when, messages) => {
    await dispatch({ type: "botPatched", bot: { ...announced, pinnedMessageId: "old" } });
    expect(bot()).toMatchObject({ threadId: "deleted", pinnedMessageId: "old" });
    await dispatch({ type: "botPatched", bot: { ...frame, ...messages } });
    await later(300);
    expect(shown()).toEqual(["one", "two"]);
    expect(bot().pinnedMessageId).toBeUndefined();
  });

  it("is read for a bot nobody looks at only when it is opened", async () => {
    await dispatch({ type: "select", id: "second" });
    await dispatch({ type: "botPatched", bot: frame });
    await later(60_000);
    expect(server.api).not.toHaveBeenCalled();
    await dispatch({ type: "select", id: "bot" });
    await later(300);
    expect(paths()).toEqual([PATH]);
    expect(shown()).toEqual(["one", "two"]);
  });

  it("leaves a conversation the person chose meanwhile to its own answer, and reads after that one failed", async () => {
    await dispatch({ type: "botPatched", bot: frame });
    await dispatch({ type: "switchTask", botId: "bot", threadId: "other" });
    await later(60_000);
    expect(server.api).not.toHaveBeenCalled();
    await dispatch({ type: "switchTaskFailed", botId: "bot", threadId: "other" });
    await later(300);
    expect(shown()).toEqual(["one", "two"]);
  });

  it("does not bring the person back from a conversation opened while the messages were read", async () => {
    let answer!: (value: unknown) => void;
    server.api.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await dispatch({ type: "botPatched", bot: frame });
    await later(300);
    await dispatch({ type: "taskSwitched", bot: { ...frame, threadId: "other", messages: [say("mine", 1)] } });
    answer(page);
    await later(0);
    expect(bot().threadId).toBe("other");
    expect(shown()).toEqual(["mine"]);
  });
});

describe("a blank new chat over the conversation that was deleted", () => {
  it("stays open, whether or not the messages come with the bot", async () => {
    await dispatch({ type: "newTask", botId: "bot", blankChat: 3 });
    await dispatch({ type: "botPatched", bot: { ...frame, ...page } });
    expect(store.getState().newChat).toMatchObject({ session: 3, botId: "bot" });
    expect(bot().threadId).toBe("kept");
    await dispatch({ type: "botPatched", bot: { ...frame, threadId: "other", tasks: [task("other")] } });
    await later(60_000);
    expect(store.getState().newChat).toMatchObject({ session: 3, botId: "bot" });
    expect(server.api).not.toHaveBeenCalled();
  });

  it("stays open when it was opened while they were read; they are read once it is left", async () => {
    const answers: Array<(value: unknown) => void> = [];
    server.api.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    await dispatch({ type: "botPatched", bot: frame });
    await later(300);
    await dispatch({ type: "newTask", botId: "bot", blankChat: 3 });
    answers[0]!(page);
    await later(60_000);
    expect(store.getState().newChat).toMatchObject({ session: 3, botId: "bot" });
    expect(answers).toHaveLength(1);
    await dispatch({ type: "select", id: "bot" });
    await later(300);
    answers[1]!(page);
    await later(0);
    expect(store.getState().newChat).toBeNull();
    expect(shown()).toEqual(["one", "two"]);
  });
});
