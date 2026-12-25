// @vitest-environment happy-dom
import { act, createElement, useReducer, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("./api", async (original) => ({ ...await original<typeof import("./api")>(), api: server.api }));

import { RoutineRunRow } from "@/components/RoutineRunCard";
import { useDeleteAllThreads } from "@/components/BotMenuDelete";
import { ChatMarkdown } from "@/components/ChatMarkdown";
import { ThreadRefsProvider, ThreadRefText } from "@/components/ThreadRefs";
import { ApiError } from "./api";
import { lacksRuns } from "./held-runs";
import { botsToAsk, loadEveryThread, noteDeleted, onceLoaded, withKnownRuns } from "./left-out-runs";
import { switchedBot } from "./snapshot-navigation";
import { initialState, reducer, StoreContext, type Action, type AppState, type Bot, type BotAnnouncement, type Message, type Task } from "./store";
import { openThread } from "./thread-navigation";

const COUNTS = { open: 1, settled: 0, archived: 0, runs: 3, settledMore: 0 };
const task = (threadId: string, extra: Partial<Task> = {}): Task => ({ threadId, title: `Chat ${threadId}`, createdAt: 1, busy: false, unread: false, ...extra });
const run = (threadId: string, extra: Partial<Task> = {}): Task => task(threadId, { title: `Run ${threadId}`, routineRunId: `r-${threadId}`, ...extra });
const { messages: _none, ...announced } = {
  id: "bot", threadId: "main", name: "Morning", title: "", description: "", notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "claude", model: "m" }, messages: [],
} satisfies Bot;
const sent = (tasks: Task[], extra: Partial<BotAnnouncement> = {}): BotAnnouncement => ({ ...announced, tasks, ...extra });
const app = (tasks: Task[], extra: Partial<Bot> = {}): AppState => ({ ...initialState, hydrated: true, selectedId: "bot", activeView: "chat", bots: [{ ...announced, messages: [], tasks, ...extra }] });
const ids = (state: AppState) => state.bots[0]!.tasks!.map((candidate) => candidate.threadId);
const known = (state: AppState, threadId: string) => state.bots[0]!.tasks!.find((candidate) => candidate.threadId === threadId);
/** Each test asks for conversations of its own: what was asked for is remembered for as long as the page lives. */
let n = 0;
const fresh = () => `old-${++n}`;

beforeEach(() => { server.api.mockReset(); });

describe("a list that left finished runs out", () => {
  const working = run("seen", { busy: true, activity: "working", turnStartedAt: 5, pinned: true, unread: true, waitingForTeammates: true, askedBy: { name: "Ada" } as Task["askedBy"] });

  it("keeps a run known here, now finished, whether the list comes on a frame, a reload or a switch", () => {
    const start = app([task("main"), working]);
    const list = [task("main", { title: "Renamed" })];
    const hydrate = { type: "hydrate", bots: [{ ...sent(list, { threadCounts: COUNTS }), messages: [] }], groups: [] } as unknown as Action;
    for (const next of [reducer(start, { type: "botPatched", bot: sent(list, { threadCounts: COUNTS }) }), reducer(start, hydrate)]) {
      expect(ids(next)).toEqual(["main", "seen"]);
      expect(known(next, "main")!.title).toBe("Renamed");
      expect(known(next, "seen")).toEqual(run("seen"));
      expect(next.bots[0]!.threadCounts).toEqual(COUNTS);
    }
    expect(switchedBot({ ...announced, messages: [], threadCounts: COUNTS } as Bot, { ...announced, messages: [], tasks: list } as Bot).threadCounts).toBeUndefined();
  });

  it("still drops an ordinary conversation it lacks", () => {
    const next = reducer(app([task("main"), task("gone"), working]), { type: "botPatched", bot: sent([task("main")], { threadCounts: COUNTS }) });
    expect(ids(next)).toEqual(["main", "seen"]);
  });

  it("a whole list, as an older server sends, still means a run it lacks was deleted", () => {
    const next = reducer(app([task("main"), working], { threadCounts: COUNTS }), { type: "botPatched", bot: sent([task("main")]) });
    expect(ids(next)).toEqual(["main"]);
    expect(next.bots[0]!.threadCounts).toBeUndefined();
    const bot = sent([task("main")]);
    expect(withKnownRuns({ tasks: [working] }, bot)).toBe(bot);
  });

  it("a frame of one changed thread, or without any, leaves what is known of the list", () => {
    const start = app([task("main"), run("seen")], { threadCounts: COUNTS });
    const partial = reducer(start, { type: "botPatched", bot: sent([run("seen", { busy: true })]), tasksPartial: true });
    expect(known(partial, "seen")!.busy).toBe(true);
    expect(partial.bots[0]!.threadCounts).toEqual(COUNTS);
    const { tasks: _tasks, ...bare } = sent([]);
    expect(reducer(start, { type: "botPatched", bot: bare as BotAnnouncement }).bots[0]!.threadCounts).toEqual(COUNTS);
  });

  it("drops a run when it is deleted, and moves the chat off one that was open", () => {
    const start = app([task("main"), run("seen")], { threadId: "seen", threadCounts: COUNTS });
    const told = reducer(start, { type: "threadsDeleted", botId: "bot", threadIds: ["seen"] });
    expect(ids(told)).toEqual(["main"]);
    const moved = reducer(told, { type: "botPatched", bot: sent([task("main")], { threadCounts: COUNTS }) });
    expect(moved.bots[0]!.threadId).toBe("main");
  });
});

describe("a run the list left out, asked for by id", () => {
  it("asks only a bot that left some out, and only for what nothing here holds", () => {
    const state = app([task("main")], { threadCounts: COUNTS });
    expect(botsToAsk(state, { botId: "bot", threadId: "x" })).toEqual(["bot"]);
    expect(botsToAsk(state, { threadId: "x" })).toEqual(["bot"]);
    expect(botsToAsk(state, { botId: "bot", threadId: "main" })).toEqual([]);
    expect(botsToAsk({ ...state, groups: [{ threadId: "room", tasks: [{ threadId: "x" }] }] as unknown as AppState["groups"] }, { threadId: "x" })).toEqual([]);
    expect(botsToAsk(app([task("main")]), { botId: "bot", threadId: "x" })).toEqual([]);
  });

  it("is learned once, however many ask, and one that is gone is not asked for again", async () => {
    const [id, gone, deleted] = [fresh(), fresh(), fresh()];
    let state = app([task("main")], { threadCounts: COUNTS });
    const dispatch = (action: Action) => { state = reducer(state, action); };
    server.api.mockImplementation(async (path: string) => {
      if (path.endsWith(id)) return { thread: run(id) };
      throw new ApiError("no such thread", 404);
    });
    const ask = (threadId: string) => new Promise<void>((done) => onceLoaded(dispatch, state, { botId: "bot", threadId }, done));
    await Promise.all([ask(id), ask(id), ask(gone)]);
    expect(known(state, id)).toEqual(run(id));
    await ask(id);
    await ask(gone);
    noteDeleted("bot", [deleted]);
    await ask(deleted);
    expect(server.api.mock.calls.map(([path]) => path).sort()).toEqual([`/api/bots/bot/threads/${id}`, `/api/bots/bot/threads/${gone}`].sort());
  });

  it("a deletion that arrives while it is asked for has the last word", async () => {
    const id = fresh();
    let state = app([task("main")], { threadCounts: COUNTS }), answer!: (value: unknown) => void;
    server.api.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const done = new Promise<void>((resolve) => onceLoaded((action) => { state = reducer(state, action); }, state, { botId: "bot", threadId: id }, resolve));
    await vi.waitFor(() => expect(server.api).toHaveBeenCalledTimes(1));
    noteDeleted("bot", [id]);
    answer({ thread: run(id) });
    await done;
    expect(ids(state)).toEqual(["main"]);
  });

  it("a failed request is tried again the next time", async () => {
    const id = fresh();
    const state = app([task("main")], { threadCounts: COUNTS });
    server.api.mockRejectedValueOnce(new ApiError("busy", 503)).mockResolvedValueOnce({ thread: run(id) });
    const dispatch = vi.fn();
    await new Promise<void>((done) => onceLoaded(dispatch, state, { botId: "bot", threadId: id }, done));
    expect(dispatch).not.toHaveBeenCalled();
    await new Promise<void>((done) => onceLoaded(dispatch, state, { botId: "bot", threadId: id }, done));
    expect(dispatch).toHaveBeenCalledWith({ type: "threadsLoaded", botId: "bot", threads: [run(id)] });
  });

  it("with an older server nothing is asked, and a click is answered at once", () => {
    const then = vi.fn();
    onceLoaded(vi.fn(), app([task("main")]), { botId: "bot", threadId: fresh() }, then);
    expect(then).toHaveBeenCalledTimes(1);
    expect(server.api).not.toHaveBeenCalled();
  });

  it("opens through its bot, which asks the server for it; without the mark it is gone, as before", () => {
    const id = fresh(), dispatch = vi.fn();
    expect(openThread(dispatch, { botId: "bot", threadId: id }, app([task("main")], { threadCounts: COUNTS }), true)).toBe(true);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "switchTask", botId: "bot", threadId: id }));
    const older = vi.fn();
    openThread(older, { botId: "bot", threadId: id }, app([task("main")]), true);
    expect(older).not.toHaveBeenCalledWith(expect.objectContaining({ type: "switchTask" }));
    expect(older).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", notice: expect.objectContaining({ kind: "thread-gone" }) }));
  });

  it("every conversation of a bot is read whole for an action on all of them", async () => {
    const id = fresh();
    server.api.mockResolvedValue({ bot: { ...announced, tasks: [task("main", { title: "Newer" }), run(id)] } });
    let state = app([task("main")], { threadCounts: COUNTS });
    await loadEveryThread((action) => { state = reducer(state, action); }, state.bots[0]);
    expect(server.api.mock.calls).toEqual([["/api/bots/bot?messages=0"]]);
    expect(ids(state)).toEqual(["main", id]);
    expect(known(state, "main")!.title, "what is known here stays").toBe("Chat main");
  });

  it("a run that starts later does not stand in for one that is missing", async () => {
    const [old, live] = [fresh(), fresh()];
    const list = (runs: number) => sent([task("main")], { threadCounts: { ...COUNTS, runs } });
    let state = reducer(app([task("main")]), { type: "botPatched", bot: list(1) });
    const lacks = () => lacksRuns(state.bots[0]!);
    expect(lacks()).toBe(true);
    state = reducer(state, { type: "botPatched", bot: sent([run(live, { busy: true })]), tasksPartial: true });
    expect(lacks()).toBe(true);
    server.api.mockResolvedValue({ bot: { ...announced, tasks: [task("main"), run(old), run(live)] } });
    await loadEveryThread((action) => { state = reducer(state, action); }, state.bots[0]);
    expect(lacks()).toBe(false);
    state = reducer(state, { type: "botPatched", bot: list(2) });
    expect(lacks(), "both are held").toBe(false);
    state = reducer(state, { type: "botPatched", bot: list(3) });
    expect(lacks(), "one was missed").toBe(true);
  });
});

describe("what draws a run", () => {
  let container: HTMLDivElement, root: Root, current: AppState;
  let actions: Action[];
  function Live({ start, children }: { start: AppState; children: ReactNode }) {
    const [state, update] = useReducer(reducer, start);
    current = state;
    const dispatch = (action: Action) => { actions.push(action); update(action); };
    return createElement(StoreContext.Provider, { value: { state, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, children);
  }
  const draw = async (start: AppState, child: ReactNode) => { await act(async () => { root.render(createElement(Live, { start, children: child })); }); };
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    actions = [];
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

  it("a finished run's row in the chat it reported to opens it, once the run is known", async () => {
    const id = fresh();
    server.api.mockResolvedValue({ thread: run(id) });
    const message = { id: "m", at: 1, role: "bot", kind: "routine.run", routineRun: { runId: "r", routineId: "x", routineName: "Morning check", status: "completed", executionThreadId: id } } as unknown as Message;
    await draw(app([task("main")], { threadCounts: COUNTS }), createElement(RoutineRunRow, { message, botId: "bot" }));
    expect(server.api.mock.calls).toEqual([[`/api/bots/bot/threads/${id}`]]);
    expect(known(current, id)).toEqual(run(id));
    const button = container.querySelector("button")!;
    expect(button).not.toBeNull();
    await act(async () => { button.click(); });
    expect(actions).toContainEqual(expect.objectContaining({ type: "switchTask", botId: "bot", threadId: id }));
  });

  it.each([["a person's message", ThreadRefText], ["a bot's reply", ChatMarkdown]] as const)("a link to one in %s turns into a link to that chat", async (_where, Text) => {
    const id = fresh();
    server.api.mockResolvedValue({ thread: run(id) });
    await draw(app([task("main")], { threadCounts: COUNTS }), createElement(ThreadRefsProvider, null, createElement(Text as typeof ThreadRefText, { text: `See [this run](openmausbot://thread/${id}?bot=bot).` })));
    expect(container.querySelector(`[data-thread-link="${id}"]`)?.textContent).toBe("this run");
  });

  it("deleting every conversation counts and deletes the finished runs too", async () => {
    const id = fresh();
    server.api.mockImplementation(async (path: string) => (path.startsWith("/api/bots/bot?") ? { bot: { ...announced, tasks: [task("main"), run(id)] } } : { bot: { ...announced, tasks: [task("new")] }, deleted: ["main", id], refused: [] }));
    let ask!: (botId: string) => void;
    function Menu() { const all = useDeleteAllThreads(); ask = all.ask; return all.dialog; }
    await draw(app([task("main")], { threadCounts: COUNTS }), createElement(Menu));
    await act(async () => { ask("bot"); });
    const confirm = [...document.querySelectorAll("button")].find((button) => /2/.test(button.textContent ?? ""))!;
    expect(confirm, document.body.textContent ?? "").toBeDefined();
    await act(async () => { confirm.click(); });
    const body = server.api.mock.calls.find(([path]) => path === "/api/bots/bot/tasks/delete")?.[1]?.body;
    expect(JSON.parse(body).threadIds.sort()).toEqual(["main", id].sort());
  });
});
