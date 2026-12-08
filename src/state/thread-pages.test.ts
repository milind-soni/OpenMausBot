import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ api: vi.fn() }));

import { api } from "./api";
import { FORK_PANEL_PAGES_PER_UPDATE, loadForkPanel, reduceForkPanel } from "./fork-panel";
import { loadFullThread, MESSAGE_PAGE_SIZE, threadPagesNewestFirst } from "./message-history";
import { initialState, type Action, type AppState, type Message } from "./store";

const apiMock = vi.mocked(api);
const message = (index: number) => ({ id: `m${index}`, at: index, role: "user", kind: "text", text: `m${index}` }) as never as Message;
const ids = (messages: Message[]) => messages.map((row) => row.id);

function serveThread(count: number, size = 2) {
  const all = Array.from({ length: count }, (_, index) => message(index));
  apiMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    const before = url.searchParams.get("before");
    const end = before ? all.findIndex((row) => row.id === before) : all.length;
    const start = Math.max(0, end - size);
    return { messages: all.slice(start, end), hasMore: start > 0, activeLeafId: `m${count - 1}` } as never;
  });
  return all;
}

const opened = (): AppState => reduceForkPanel(initialState,
  { type: "openForkPanel", kind: "group", ownerId: "room", threadId: "t", loadId: "load-1" });

beforeEach(() => {
  apiMock.mockReset();
});

describe("paging a thread newest first", () => {
  it("hands over the newest page first, then everything loaded so far, oldest first", async () => {
    serveThread(5);
    const seen: string[][] = [];
    for await (const loaded of threadPagesNewestFirst("t")) seen.push(ids(loaded.messages));
    expect(seen).toEqual([["m3", "m4"], ["m1", "m2", "m3", "m4"], ["m0", "m1", "m2", "m3", "m4"]]);
    expect(apiMock.mock.calls.map(([path]) => path)).toEqual([
      `/api/threads/t/messages?limit=${MESSAGE_PAGE_SIZE}`,
      `/api/threads/t/messages?limit=${MESSAGE_PAGE_SIZE}&before=m3`,
      `/api/threads/t/messages?limit=${MESSAGE_PAGE_SIZE}&before=m1`,
    ]);
  });

  it("still loads a whole thread for callers that need all of it", async () => {
    const all = serveThread(7);
    const loaded = await loadFullThread("t");
    expect(ids(loaded.messages)).toEqual(ids(all));
    expect(loaded.activeLeafId).toBe("m6");
  });
});

describe("the fork panel on a long thread", () => {
  it("shows the newest page before the older pages arrive", async () => {
    serveThread(6);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (path: string) => {
      if (path.includes("before=")) await held;
      return first(path);
    });
    const actions: Action[] = [];
    const done = loadForkPanel("t", "load-1", (action) => actions.push(action), () => {});
    await vi.waitFor(() => expect(actions).toHaveLength(1));
    let state = reduceForkPanel(opened(), actions[0] as never);
    expect(state.forkPanel?.loading).toBe(false);
    expect(ids(state.forkPanel!.messages)).toEqual(["m4", "m5"]);
    release();
    await done;
    for (const action of actions.slice(1)) state = reduceForkPanel(state, action as never);
    expect(ids(state.forkPanel!.messages)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"]);
  });

  it("updates the panel every few pages, not on each one", async () => {
    serveThread(2 * (FORK_PANEL_PAGES_PER_UPDATE + 5), 2);
    const actions: Action[] = [];
    await loadForkPanel("t", "load-1", (action) => actions.push(action), () => {});
    expect(actions.map((action) => action.type)).toEqual(["forkPanelLoaded", "forkPanelLoaded", "forkPanelLoaded"]);
    expect((actions.at(-1) as Extract<Action, { type: "forkPanelLoaded" }>).messages).toHaveLength(2 * (FORK_PANEL_PAGES_PER_UPDATE + 5));
  });

  it("keeps a reply that arrives while older pages are still loading", async () => {
    serveThread(4);
    const actions: Action[] = [];
    await loadForkPanel("t", "load-1", (action) => actions.push(action), () => {});
    let state = reduceForkPanel(opened(), actions[0] as never);
    state = reduceForkPanel(state, { type: "forkPanelMessage", threadId: "t", message: { ...message(9), parentId: "m3" } });
    for (const action of actions.slice(1)) state = reduceForkPanel(state, action as never);
    expect(ids(state.forkPanel!.messages)).toEqual(["m0", "m1", "m2", "m3", "m9"]);
  });

  it("stops filling in a thread once the panel loads another one", async () => {
    serveThread(6);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (path: string) => {
      if (path.includes("before=")) await held;
      return first(path);
    });
    const older: Action[] = [];
    const stale = loadForkPanel("t", "load-1", (action) => older.push(action), () => {});
    await vi.waitFor(() => expect(older).toHaveLength(1));
    const newer = loadForkPanel("t", "load-2", () => {}, () => {});
    release();
    await Promise.all([stale, newer]);
    expect(older).toHaveLength(1);
  });

  it("reports a failure only when nothing could be shown", async () => {
    apiMock.mockRejectedValueOnce(new Error("offline"));
    const failed: Action[] = [];
    const errors: unknown[] = [];
    await loadForkPanel("t", "load-1", (action) => failed.push(action), (error) => errors.push(error));
    expect(failed.map((action) => action.type)).toEqual(["forkPanelLoadFailed"]);
    expect(errors).toHaveLength(1);

    apiMock.mockResolvedValueOnce({ messages: [message(4), message(5)], hasMore: true, activeLeafId: "m5" } as never);
    apiMock.mockRejectedValueOnce(new Error("offline"));
    const partial: Action[] = [];
    await loadForkPanel("t", "load-1", (action) => partial.push(action), () => {});
    expect(partial.map((action) => action.type)).toEqual(["forkPanelLoaded", "forkPanelLoaded"]);
    expect(partial.map((action) => (action as Extract<Action, { type: "forkPanelLoaded" }>).olderPending)).toEqual([true, false]);
  });

  it("shows the pages it already has when a later page fails", async () => {
    apiMock.mockResolvedValueOnce({ messages: [message(4), message(5)], hasMore: true, activeLeafId: "m5" } as never);
    apiMock.mockResolvedValueOnce({ messages: [message(2), message(3)], hasMore: true, activeLeafId: "m5" } as never);
    apiMock.mockRejectedValueOnce(new Error("offline"));
    const actions: Action[] = [];
    const errors: unknown[] = [];
    await loadForkPanel("t", "load-1", (action) => actions.push(action), (error) => errors.push(error));
    expect(actions.map((action) => action.type)).toEqual(["forkPanelLoaded", "forkPanelLoaded"]);
    expect(ids((actions.at(-1) as Extract<Action, { type: "forkPanelLoaded" }>).messages)).toEqual(["m2", "m3", "m4", "m5"]);
    expect(errors).toHaveLength(1);
  });

  it("keeps a live patch to a row whose page is loaded but not shown yet", async () => {
    serveThread(6);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (path: string) => {
      if (path.includes("before=m2")) await held;
      return first(path);
    });
    const actions: Action[] = [];
    const done = loadForkPanel("t", "load-1", (action) => actions.push(action), () => {});
    await vi.waitFor(() => expect(apiMock.mock.calls.some(([path]) => path.includes("before=m2"))).toBe(true));
    let state = reduceForkPanel(opened(), actions[0] as never);
    expect(state.forkPanel?.olderPending).toBe(true);
    state = reduceForkPanel(state, { type: "forkPanelMessage", threadId: "t", message: { ...message(3), text: "patched" }, patch: true });
    expect(ids(state.forkPanel!.messages)).toEqual(["m4", "m5"]);
    release();
    await done;
    for (const action of actions.slice(1)) state = reduceForkPanel(state, action as never);
    expect(ids(state.forkPanel!.messages)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"]);
    expect(state.forkPanel!.messages.find((row) => row.id === "m3")?.text).toBe("patched");
    expect(state.forkPanel).toMatchObject({ olderPending: false, heldPatches: undefined });
    state = reduceForkPanel(state, { type: "forkPanelMessage", threadId: "t", message: { ...message(8), text: "elsewhere" }, patch: true });
    expect(state.forkPanel!.messages).toHaveLength(6);
  });

  it("lets go of a patch whose row never came in, but not of a new reply", async () => {
    apiMock.mockResolvedValueOnce({ messages: [message(4), message(5)], hasMore: true, activeLeafId: "m5" } as never);
    let fail!: (error: Error) => void;
    apiMock.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }) as never);
    const actions: Action[] = [];
    const done = loadForkPanel("t", "load-1", (action) => actions.push(action), () => {});
    await vi.waitFor(() => expect(actions).toHaveLength(1));
    let state = reduceForkPanel(opened(), actions[0] as never);
    state = reduceForkPanel(state, { type: "forkPanelMessage", threadId: "t", message: { ...message(1), text: "patched" }, patch: true });
    state = reduceForkPanel(state, { type: "forkPanelMessage", threadId: "t", message: { ...message(9), parentId: "m5" } });
    expect(ids(state.forkPanel!.messages)).toEqual(["m4", "m5", "m9"]);
    fail(new Error("offline"));
    await done;
    for (const action of actions.slice(1)) state = reduceForkPanel(state, action as never);
    expect(ids(state.forkPanel!.messages)).toEqual(["m4", "m5", "m9"]);
    expect(state.forkPanel).toMatchObject({ olderPending: false, heldPatches: undefined });
  });
});
