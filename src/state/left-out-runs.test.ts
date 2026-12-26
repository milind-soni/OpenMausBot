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
import { botsToAsk, loadEveryThread, noteDeleted, onceLoaded, recheckOpenRuns, withKnownRuns } from "./left-out-runs";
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

  const list = [task("main", { title: "Renamed" })];
  const hydrate = (extra: object = {}) => ({ type: "hydrate", bots: [{ ...sent(list, { threadCounts: COUNTS }), messages: [] }], groups: [], ...extra }) as unknown as Action;

  it("keeps a run known here, now finished, when the list comes on a frame", () => {
    const next = reducer(app([task("main"), working]), { type: "botPatched", bot: sent(list, { threadCounts: COUNTS }) });
    expect(ids(next)).toEqual(["main", "seen"]);
    expect(known(next, "main")!.title).toBe("Renamed");
    expect(known(next, "seen")).toEqual(run("seen"));
    expect(next.bots[0]!.threadCounts).toEqual(COUNTS);
    expect(switchedBot({ ...announced, messages: [], threadCounts: COUNTS } as Bot, { ...announced, messages: [], tasks: list } as Bot).threadCounts).toBeUndefined();
  });

  it("a list that is read again keeps no run known before, which may have changed or gone meanwhile", () => {
    const next = reducer(app([task("main"), working, run("other")], { threadId: "other" }), hydrate());
    expect(ids(next)).toEqual(["main"]);
    expect(next.bots[0]).toMatchObject({ threadId: "main", threadCounts: COUNTS });
    expect(lacksRuns(next.bots[0]!)).toBe(true);
  });

  it("a list that is read again keeps the open run while the chat stays on it, and no other", () => {
    const opened = app([task("main"), working, run("other")], { threadId: "other", switchingTo: "main" });
    expect(ids(reducer(opened, hydrate({ preserveNavigation: true })))).toEqual(["main", "other"]);
    const handedOver = app([task("main"), working, run("other", { openedBy: { botId: "chief" } as Task["openedBy"] })], { threadId: "other" });
    const next = reducer(handedOver, hydrate());
    expect(ids(next)).toEqual(["main", "other"]);
    expect(next.bots[0]!.threadId).toBe("other");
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

describe("the open run, once a list has left it out", () => {
  const cut = (extra: Partial<BotAnnouncement> = {}) => sent([task("main")], { threadCounts: COUNTS, ...extra });
  const setup = (id: string) => {
    let state = app([task("main"), run(id, { approvalMode: "ask" })], { threadId: id, threadCounts: COUNTS });
    const dispatch = (action: Action) => { state = reducer(state, action); };
    const arrives = (bot: BotAnnouncement, tasksPartial = false) => {
      dispatch({ type: "botPatched", bot, ...(tasksPartial ? { tasksPartial: true as const } : {}) });
      recheckOpenRuns(dispatch, () => state, [bot]);
    };
    return { arrives, dispatch, state: () => state };
  };
  const paths = () => server.api.mock.calls.map(([path]) => path);
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
  const page = { messages: [{ id: "m", at: 1, role: "bot" as const, kind: "text" as const, text: "Hi", parentId: null }], hasMore: true, activeLeafId: "m" };

  it("is asked for again and takes the model and approval level the whole bot was given", async () => {
    const id = fresh(), { arrives, state } = setup(id), changed = { approvalMode: "full" as const, modelSelection: { instanceId: "other", model: "new" } };
    server.api.mockResolvedValue({ thread: run(id, changed) });
    arrives(cut(changed));
    await vi.waitFor(() => expect(known(state(), id)).toMatchObject(changed));
    expect(paths()).toEqual([`/api/bots/bot/threads/${id}`]);
    expect(state().bots[0]).toMatchObject({ threadId: id, threadCounts: COUNTS });
    arrives(sent([task("main"), run(id)], { threadCounts: COUNTS }));
    expect(server.api, "a list that carries it says it all").toHaveBeenCalledTimes(1);
  });

  it("does not stand for the transcript that chat is still waiting for", async () => {
    const id = fresh();
    let state = app([task("main"), run(id)], { threadId: id, threadCounts: COUNTS, awaitingThreadSnapshot: true });
    server.api.mockResolvedValue({ thread: run(id, { title: "Renamed" }) });
    recheckOpenRuns((action) => { state = reducer(state, action); }, () => state, [cut()]);
    await vi.waitFor(() => expect(known(state, id)!.title).toBe("Renamed"));
    expect(state.bots[0]!.awaitingThreadSnapshot).toBe(true);
  });

  it("goes when the server no longer has it or no longer shows it, and the chat moves to the one the server has open", async () => {
    const id = fresh(), { arrives, state } = setup(id);
    server.api.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/threads/")) return page;
      if (path.includes("/threads/")) throw new ApiError("no such thread", 404);
      return { bot: sent([task("main")], { pinnedMessageId: "m" }) };
    });
    arrives(cut());
    await vi.waitFor(() => expect(state().bots[0]!.messages).toHaveLength(1));
    expect(ids(state())).toEqual(["main"]);
    expect(state().bots[0]).toMatchObject({ ...page, threadId: "main", pinnedMessageId: "m", awaitingThreadSnapshot: false, threadCounts: COUNTS });
    expect(paths()).toEqual([`/api/bots/bot/threads/${id}`, "/api/bots/bot?messages=0", "/api/threads/main/messages?limit=200"]);
  });

  it("shows what arrived in the chat it moves to while its messages were read, and moves nobody who left it", async () => {
    for (const left of [false, true]) {
      const { arrives, dispatch, state } = setup(fresh());
      let answer!: (value: unknown) => void;
      server.api.mockReset();
      server.api.mockImplementation((path: string) => path.startsWith("/api/threads/") ? new Promise((resolve) => { answer = resolve; })
        : path.includes("/threads/") ? Promise.reject(new ApiError("no such thread", 404)) : Promise.resolve({ bot: sent([task("main")]) }));
      arrives(cut());
      await vi.waitFor(() => expect(server.api).toHaveBeenCalledTimes(3));
      dispatch({ type: "messageAdded", threadId: "main", message: { id: "new", parentId: "m", at: 2, role: "bot", kind: "text", text: "Done" } });
      if (left) dispatch({ type: "taskSwitched", bot: { ...state().bots[0]!, threadId: "made", pinnedMessageId: "kept", tasks: [task("main"), task("made")], messages: [] } });
      answer(page);
      await settled();
      expect(state().bots[0]).toMatchObject(left ? { threadId: "made", pinnedMessageId: "kept" } : { threadId: "main" });
      expect(state().bots[0]!.messages.map((message) => message.id)).toEqual(left ? [] : ["m", "new"]);
    }
  });

  /** The open run is gone, and the bot read to learn which chat is open instead has not answered yet. */
  const goneAndSlow = async (id: string, tasks = [task("main")]) => {
    let answer!: (value: unknown) => void;
    const chat = setup(id);
    server.api.mockImplementation((path: string) => path.startsWith("/api/threads/") ? Promise.resolve(page)
      : path.includes("/threads/") ? Promise.reject(new ApiError("no such thread", 404)) : new Promise((resolve) => { answer = resolve; }));
    chat.arrives(cut());
    await vi.waitFor(() => expect(server.api).toHaveBeenCalledTimes(2));
    return { ...chat, answers: async () => { answer({ bot: { ...sent(tasks), messages: [] } }); await settled(); } };
  };

  it("leaves a person who has opened a blank new chat meanwhile in it, also once its first message is on its way", async () => {
    for (const sending of [false, true]) {
      const { answers, dispatch, state } = await goneAndSlow(fresh());
      dispatch({ type: "newTask", botId: "bot", blankChat: 7 });
      if (sending) dispatch({ type: "newChatPending", session: 7, pending: { message: { id: "first", at: 1, role: "user", kind: "text", text: "Hi" } } });
      const open = state().newChat;
      expect(open).toMatchObject({ session: 7, botId: "bot" });
      await answers();
      expect(state().newChat).toEqual(open);
      expect(state().bots[0], "the chat behind it").toMatchObject({ threadId: "main", messages: page.messages, awaitingThreadSnapshot: false });
      server.api.mockReset();
    }
  });

  it("leaves a person whose first message has made a new chat meanwhile in that one", async () => {
    const { answers, dispatch, state } = await goneAndSlow(fresh());
    const first: Message = { id: "first", at: 1, role: "user", kind: "text", text: "Hi" };
    dispatch({ type: "taskSwitched", bot: { ...state().bots[0]!, threadId: "made", tasks: [task("main"), task("made")], messages: [first] } });
    dispatch({ type: "threadsDeleted", botId: "bot", threadIds: ["main"] });
    await answers();
    expect(state().bots[0]).toMatchObject({ threadId: "made", messages: [first] });
    expect(ids(state())).toEqual(["made"]);
  });

  it("brings back no run that was deleted while the bot was read, and learns the chat it moves to", async () => {
    const [id, other] = [fresh(), fresh()], { answers, dispatch, state } = await goneAndSlow(id, [task("main"), run(other)]);
    dispatch({ type: "threadsLoaded", botId: "bot", threads: [run(other)] });
    dispatch({ type: "threadsDeleted", botId: "bot", threadIds: [other, "main"] });
    expect(ids(state())).toEqual([]);
    await answers();
    expect(ids(state())).toEqual(["main"]);
    expect(state().bots[0]!.threadId).toBe("main");
  });

  it("stays when a frame carried it before the server's answer that it was gone", async () => {
    const id = fresh(), { arrives, state } = setup(id);
    let refuse!: (error: unknown) => void;
    server.api.mockReturnValue(new Promise((_, reject) => { refuse = reject; }));
    arrives(cut());
    arrives(sent([run(id, { title: "Back" })]), true);
    refuse(new ApiError("no such thread", 404));
    await settled();
    expect(known(state(), id)!.title).toBe("Back");
    expect(server.api).toHaveBeenCalledTimes(1);
  });

  it("is asked for a few at a time, however many bots have one open", async () => {
    const bots = Array.from({ length: 12 }, (_, at) => ({ ...announced, id: `bot-${at}`, threadId: "open", messages: [], tasks: [run("open")], threadCounts: COUNTS }));
    const open: Array<() => void> = [];
    let most = 0;
    server.api.mockImplementation(() => new Promise((resolve) => { open.push(() => resolve({ thread: run("open") })); most = Math.max(most, open.length); }));
    recheckOpenRuns(vi.fn(), () => ({ ...initialState, bots }), bots.map(({ id }) => cut({ id })));
    for (let done = 0; done < 12; done++) { await settled(); open.shift()!(); }
    await settled();
    expect(server.api).toHaveBeenCalledTimes(12);
    expect(most).toBe(4);
  });

  it("goes all the same when the person has opened another chat meanwhile, which stays open", async () => {
    const id = fresh(), { arrives, dispatch, state } = setup(id);
    server.api.mockRejectedValue(new ApiError("no such thread", 404));
    arrives(cut());
    dispatch({ type: "taskSwitched", bot: { ...state().bots[0]!, threadId: "main" } });
    expect(ids(state())).toEqual(["main", id]);
    await vi.waitFor(() => expect(ids(state())).toEqual(["main"]));
    expect(state().bots[0]!.threadId).toBe("main");
    expect(paths()).toEqual([`/api/bots/bot/threads/${id}`]);
  });

  it("keeps what a frame said of it while it was asked for", async () => {
    const id = fresh(), { arrives, state } = setup(id);
    let answer!: (value: unknown) => void;
    server.api.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    arrives(cut());
    arrives(sent([run(id, { title: "Newest" })]), true);
    answer({ thread: run(id, { title: "Older" }) });
    await settled();
    expect(known(state(), id)!.title).toBe("Newest");
  });

  it("is asked for once more when the bot changed again meanwhile, and not after a failure", async () => {
    const id = fresh(), { arrives, state } = setup(id);
    let answer!: (value: unknown) => void;
    server.api.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; })).mockResolvedValueOnce({ thread: run(id, { title: "Second" }) }).mockRejectedValueOnce(new ApiError("busy", 503));
    arrives(cut());
    arrives(cut());
    arrives(cut());
    expect(server.api).toHaveBeenCalledTimes(1);
    answer({ thread: run(id, { title: "First" }) });
    await vi.waitFor(() => expect(known(state(), id)!.title).toBe("Second"));
    expect(server.api).toHaveBeenCalledTimes(2);
    arrives(cut());
    await settled();
    expect(server.api).toHaveBeenCalledTimes(3);
    expect(known(state(), id)!.title).toBe("Second");
  });

  it("is not asked for when it was deleted, is an ordinary chat, or the server leaves nothing out", async () => {
    const id = fresh(), { arrives } = setup(id);
    noteDeleted("bot", [id]);
    arrives(cut());
    const ordinary = app([task("main"), task("chat")], { threadId: "chat" });
    recheckOpenRuns(vi.fn(), () => ordinary, [cut()]);
    recheckOpenRuns(vi.fn(), () => app([run("open")], { threadId: "open" }), [sent([task("main")])]);
    await settled();
    expect(server.api).not.toHaveBeenCalled();
  });
});

describe("on a Team Cloud, where a list opens each bot on the person's own chat", () => {
  const list = [task("main"), task("own", { private: true })], asked = ["olive@acme.test"];
  const bots = [{ ...sent(list, { threadId: "own", threadCounts: COUNTS, accessAsked: asked }), messages: [] }, { ...announced, id: "maus", messages: [], tasks: [task("main")] }];
  const read = (start: AppState, extra: object = {}) => {
    let state = reducer(start, { type: "hydrate", bots, groups: [], home: "maus", ...extra } as unknown as Action);
    recheckOpenRuns((action) => { state = reducer(state, action); }, () => state, bots);
    return () => state;
  };

  it("goes there off a finished run that was open, asking for nothing; a page with nothing open starts at home", () => {
    const id = fresh(), state = read(app([...list, run(id)], { threadId: id, threadCounts: COUNTS }))();
    expect(state).toMatchObject({ selectedId: "bot", home: "maus" });
    expect(state.bots[0]).toMatchObject({ threadId: "own", threadCounts: COUNTS, accessAsked: asked });
    expect(ids(state)).toEqual(["main", "own"]);
    expect(read(initialState)().selectedId).toBe("maus");
    expect(server.api).not.toHaveBeenCalled();
  });

  it("stays on the finished run somebody opened while it was read, and asks for that one alone", async () => {
    const id = fresh();
    server.api.mockResolvedValue({ thread: run(id, { title: "Newer" }) });
    const state = read({ ...app([...list, run(id)], { threadId: id }), transcriptGeneration: { [id]: 1 } }, { preserveNavigation: true, navigationSince: {} });
    await vi.waitFor(() => expect(known(state(), id)!.title).toBe("Newer"));
    expect(ids(state())).toEqual(["main", "own", id]);
    expect(state().bots[0]).toMatchObject({ threadId: id, threadCounts: COUNTS, accessAsked: asked });
    expect(server.api.mock.calls).toEqual([[`/api/bots/bot/threads/${id}`]]);
  });

  it("learns whom the person asked for access and what is left out from one frame, and one changed thread changes no count", () => {
    const start = app(list, { threadId: "own" });
    const told = reducer(start, { type: "botPatched", bot: sent(list, { threadCounts: COUNTS, accessAsked: asked }) });
    expect(told.bots[0]).toMatchObject({ threadId: "own", threadCounts: COUNTS, accessAsked: asked });
    const renamed = reducer(told, { type: "botPatched", bot: sent([task("main", { title: "Renamed" })], { accessAsked: asked }), tasksPartial: true });
    expect(renamed.bots[0]).toMatchObject({ threadId: "own", threadCounts: COUNTS, accessAsked: asked });
    const answered = reducer(told, { type: "botPatched", bot: sent([task("main")]), tasksPartial: true }).bots[0]!;
    expect([answered.threadCounts, answered.accessAsked]).toEqual([COUNTS, undefined]);
    const whole = reducer(told, { type: "botPatched", bot: sent(list) }).bots[0]!;
    expect([whole.threadCounts, whole.accessAsked]).toEqual([undefined, undefined]);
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

  it("deleting the closed ones when none of the finished runs is closed says that nothing went, and asks nothing", async () => {
    const id = fresh();
    server.api.mockResolvedValue({ bot: { ...announced, tasks: [task("main"), run(id)] } });
    let ask!: (botId: string, scope: "closed") => void;
    function Menu() { const all = useDeleteAllThreads(); ask = all.ask; return all.dialog; }
    await draw(app([task("main")], { threadCounts: COUNTS }), createElement(Menu));
    await act(async () => { ask("bot", "closed"); });
    expect(actions.filter((action) => action.type === "notice")).toEqual([{ type: "notice", notice: { kind: "note", botName: null, text: "Deleted: 0." } }]);
    expect(document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open]')).toBeNull();
    expect(server.api.mock.calls.map(([path]) => path)).toEqual(["/api/bots/bot?messages=0"]);
  });
});
