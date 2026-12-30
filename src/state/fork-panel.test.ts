import { expect, it } from "vitest";
import { addForkOptimistic, reduceForkPanel, removeForkOptimistic, type ForkPanelState } from "./fork-panel";
import { openBotThread } from "./thread-navigation";
import { initialState, reducer, type AppState, type Message } from "./store";

const source: Message = { id: "source", role: "user", kind: "text", text: "Start", at: 1, parentId: null };
const panel = (): ForkPanelState => ({
  kind: "bot", ownerId: "bot", threadId: "fork", messages: [source], activeLeafId: source.id,
  loading: false, loadId: "load-1", loadFailed: false,
});
const state = (forkPanel = panel()): AppState => ({
  forkPanel, bots: [{ id: "bot", threadId: "main" }], groups: [],
}) as unknown as AppState;

it("reconciles a send in the fork panel and keeps an off-leaf insertion off the visible path", () => {
  const sent = addForkOptimistic(state(), { type: "send", botId: "bot", threadId: "fork", text: "Continue", sendId: "send-1" });
  expect(sent.forkPanel?.messages.at(-1)?.id).toBe("optimistic-send-1");
  const confirmed: Message = { id: "confirmed", role: "user", kind: "text", text: "Continue", at: 2, parentId: source.id, sendId: "send-1" };
  const arrived = reduceForkPanel(sent, { type: "forkPanelMessage", threadId: "fork", message: confirmed });
  expect(arrived.forkPanel?.messages.map((message) => message.id)).toEqual(["source", "confirmed"]);
  expect(arrived.forkPanel?.activeLeafId).toBe("confirmed");
  const offLeaf: Message = { id: "artifact", role: "bot", kind: "text", text: "Late", at: 3, parentId: source.id };
  const late = reduceForkPanel(arrived, { type: "forkPanelMessage", threadId: "fork", message: offLeaf });
  expect(late.forkPanel?.activeLeafId).toBe("confirmed");
});

it("restores the fork leaf after a failed optimistic send", () => {
  const sent = addForkOptimistic(state(), { type: "send", botId: "bot", threadId: "fork", text: "Continue", sendId: "send-1" });
  const removed = removeForkOptimistic(sent, { type: "optimisticMessageRemoved", threadId: "fork", sendId: "send-1" });
  expect(removed.forkPanel?.messages).toEqual([source]);
  expect(removed.forkPanel?.activeLeafId).toBe(source.id);
});

it("removes a failed bot fork send before buffering background thread events", () => {
  const start = {
    ...initialState,
    bots: [{ id: "bot", threadId: "main", messages: [], tasks: [{ threadId: "fork" }] }],
    forkPanel: panel(),
  } as unknown as AppState;
  const sent = addForkOptimistic(start, { type: "send", botId: "bot", threadId: "fork", text: "Continue", sendId: "send-1" });
  const removed = reducer(sent, { type: "optimisticMessageRemoved", threadId: "fork", sendId: "send-1" });
  expect(removed.forkPanel?.messages).toEqual([source]);
  expect(removed.forkPanel?.activeLeafId).toBe(source.id);
});

it("switches to the selected branch in the panel while keeping the source thread selected", () => {
  const alternate: Message = { ...source, id: "alternate", at: 2 };
  const answer: Message = { ...source, id: "answer", role: "bot", at: 3, parentId: alternate.id };
  const start = {
    ...initialState,
    bots: [{ id: "bot", threadId: "main", activeLeafId: "main-leaf" }],
    forkPanel: { ...panel(), messages: [source, alternate, answer] },
  } as unknown as AppState;
  const switched = reducer(start, { type: "switchBranch", botId: "bot", threadId: "fork", messageId: alternate.id });
  expect(switched.forkPanel?.activeLeafId).toBe(answer.id);
  expect(switched.bots[0]?.activeLeafId).toBe("main-leaf");
});

it("ignores a stale load failure after retrying the same fork", () => {
  const retry = reduceForkPanel(state(), { type: "openForkPanel", kind: "bot", ownerId: "bot", threadId: "fork", loadId: "load-2" });
  expect(reduceForkPanel(retry, { type: "forkPanelLoadFailed", threadId: "fork", loadId: "load-1" })).toBe(retry);
  const failed = reduceForkPanel(retry, { type: "forkPanelLoadFailed", threadId: "fork", loadId: "load-2" });
  expect(failed.forkPanel).toMatchObject({ loading: false, loadFailed: true });
});

it("prefers a live patch over an older fetched copy while loading", () => {
  const loading = reduceForkPanel(state(), { type: "openForkPanel", kind: "bot", ownerId: "bot", threadId: "fork", loadId: "load-2" });
  const live: Message = { ...source, text: "Updated" };
  const updated = reduceForkPanel(loading, { type: "forkPanelMessage", threadId: "fork", message: live, patch: true });
  const loaded = reduceForkPanel(updated, { type: "forkPanelLoaded", threadId: "fork", loadId: "load-2", messages: [source], activeLeafId: source.id });
  expect(loaded.forkPanel).toMatchObject({ loading: false, activeLeafId: source.id });
  expect(loaded.forkPanel?.messages[0]?.text).toBe("Updated");
});

const twoBots = (beside: boolean, held = { ownerId: "bot", threadId: "other" }) => ({
  ...initialState, activeView: "chat", selectedId: "bot",
  bots: [
    { id: "bot", threadId: "main", messages: [], tasks: [{ threadId: "main" }, { threadId: "other" }, { threadId: "third" }] },
    { id: "second", threadId: "s1", messages: [], tasks: [{ threadId: "s1" }] },
  ],
  forkPanel: { ...panel(), ...held, beside },
}) as unknown as AppState;
const held = (state: AppState) => state.forkPanel?.threadId ?? null;

it("a conversation opened beside the chat stays while the chat moves to others, and a fork still closes", () => {
  const moves = [
    { type: "switchTask", botId: "bot", threadId: "third" },
    { type: "select", id: "second" },
    { type: "newTask", botId: "bot", blankChat: 1 },
  ] as const;
  for (const move of moves) expect(held(reducer(twoBots(true), move)), move.type).toBe("other");
  for (const move of moves.slice(0, 2)) expect(held(reducer(twoBots(false), move)), move.type).toBeNull();
});

it("closes the conversation beside once the chat shows that same one", () => {
  expect(held(reducer(twoBots(true), { type: "switchTask", botId: "bot", threadId: "other" }))).toBeNull();
  expect(held(reducer(twoBots(true, { ownerId: "second", threadId: "s1" }), { type: "select", id: "second" }))).toBeNull();
});

it("opening another of that bot's conversations keeps the one beside, even when it is the bot's current one", () => {
  for (const threadsShown of [false, true]) {
    let state = { ...twoBots(true, { ownerId: "bot", threadId: "main" }), selectedId: "second" } as AppState;
    openBotThread((action) => { state = reducer(state, action); }, state.bots[0]!, "third", threadsShown);
    expect(held(state), `threadsShown=${threadsShown}`).toBe("main");
    expect(held(reducer(state, { type: "switchTaskFailed", botId: "bot", threadId: "third" })), "the chat is back on it").toBeNull();

    let same = { ...twoBots(true, { ownerId: "bot", threadId: "third" }), selectedId: "second" } as AppState;
    openBotThread((action) => { same = reducer(same, action); }, same.bots[0]!, "third", threadsShown);
    expect(held(same), `same target threadsShown=${threadsShown}`).toBeNull();

    let fork = { ...twoBots(false, { ownerId: "bot", threadId: "main" }), selectedId: "second" } as AppState;
    openBotThread((action) => { fork = reducer(fork, action); }, fork.bots[0]!, "third", threadsShown);
    expect(held(fork), `fork threadsShown=${threadsShown}`).toBeNull();
  }
});
