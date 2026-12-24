import { describe, expect, it } from "vitest";

import type { HandoffView } from "../coordinator.ts";
import type { BotRecord, GroupRecord, TaskRecord } from "../store.ts";
import { createWatchedThreads } from "./watched-threads.ts";

const task = (threadId: string, title: string, extra: Partial<TaskRecord> = {}) => ({ threadId, title, createdAt: 1, ...extra }) as TaskRecord;
const bot = (id: string, tasks: TaskRecord[]) => ({ id, name: id, threadId: tasks[0]!.threadId, tasks }) as unknown as BotRecord;

function world() {
  const scout = bot("scout", [task("s-main", "Main"), task("s-notes", "Release notes"), task("s-old", "Old", { archivedAt: 5 })]);
  const coder = bot("coder", [
    task("c-main", "Coder main"),
    task("c-asked", "Asked by Scout", { openedBy: { kind: "work", botId: "scout", name: "scout", threadId: "s-main", at: 2 } } as Partial<TaskRecord>),
    task("c-done", "Done for Scout", { openedBy: { kind: "work", botId: "scout", name: "scout", threadId: "s-main", at: 2 }, closedBy: { botId: "scout", name: "scout", at: 9 }, archivedAt: 9 } as Partial<TaskRecord>),
    task("c-filed", "Archived by the person", { openedBy: { kind: "work", botId: "scout", name: "scout", threadId: "s-main", at: 2 }, archivedAt: 9 } as Partial<TaskRecord>),
    task("c-other", "Asked by Writer", { openedBy: { kind: "work", botId: "writer", name: "writer", threadId: "w-main", at: 2 } } as Partial<TaskRecord>),
  ]);
  const writer = bot("writer", [task("w-main", "Writer main")]);
  const groups = [
    { id: "g-in", name: "Launch", threadId: "r-1", memberIds: ["scout", "coder"], tasks: [{ threadId: "r-1", title: "Launch plan", createdAt: 1 }, { threadId: "r-2", title: "Shelved", createdAt: 1, archivedAt: 3 }] },
    { id: "g-out", name: "Private", threadId: "r-9", memberIds: ["writer"], tasks: [{ threadId: "r-9", title: "Not yours", createdAt: 1 }] },
  ] as unknown as GroupRecord[];
  const bots = [scout, coder, writer];
  const state = { busy: new Set<string>(), queued: new Set<string>(), roomWorking: new Set<string>(), handedIn: new Set<string>(), awaiting: new Set<string>(), nodes: [] as HandoffView[] };
  const watched = createWatchedThreads({
    store: {
      bot: (id) => bots.find((one) => one.id === id) ?? null,
      bots,
      groups,
      taskByThread: (botId, threadId) => bots.find((one) => one.id === botId)?.tasks?.find((one) => one.threadId === threadId),
      groupTaskByThread: (groupId, threadId) => groups.find((one) => one.id === groupId)?.tasks?.find((one) => one.threadId === threadId),
    },
    coordinator: { active: () => state.nodes, activeDirect: (threadId) => state.handedIn.has(threadId), awaitingTeammateThreads: () => state.awaiting },
    roomFeedsBot: () => true,
    threadBusy: (botId, threadId) => state.busy.has(`${botId}/${threadId}`),
    roomThreadWorking: (_groupId, threadId) => state.roomWorking.has(threadId),
    queued: { direct: (botId, threadId) => state.queued.has(`${botId}/${threadId}`), room: (threadId) => state.queued.has(threadId) },
  });
  return { scout, state, watched };
}

const all = () => true;

describe("which threads a wait may name", () => {
  it("names its own threads, ones it opened on a teammate, and threads of its rooms, by their titles", () => {
    const { scout, watched } = world();
    expect(watched.named(scout, "s-main", "s-notes", all)).toEqual({ threadId: "s-notes", title: "Release notes" });
    expect(watched.named(scout, "s-main", "c-asked", all)).toEqual({ threadId: "c-asked", title: "Asked by Scout" });
    expect(watched.named(scout, "s-main", "r-1", all)).toEqual({ threadId: "r-1", title: "Launch plan" });
  });

  it("reads a thread it cannot see exactly as one that does not exist", () => {
    const { scout, watched } = world();
    for (const hidden of ["c-main", "c-other", "w-main", "r-9", "no-such-thread"]) expect(watched.named(scout, "s-main", hidden, all), hidden).toBeNull();
    expect(watched.named(scout, "s-main", "s-notes", (id) => id !== "s-notes")).toBeNull();
    expect(watched.named(scout, "s-main", "r-1", (id) => id !== "r-1")).toBeNull();
  });

  it("calls the chat the turn runs in its own", () => {
    const { scout, watched } = world();
    expect(watched.named(scout, "s-main", "s-main", all)).toBe("self");
  });
});

describe("whether a watched thread still has work", () => {
  it("counts a running turn, a queued message, open handed work and a turn parked on teammates in a direct thread", () => {
    const { state, watched } = world();
    const busy = (id: string) => watched.busy({ botId: "scout" }, id, all);
    expect(busy("c-asked")).toBe(false);
    state.busy.add("coder/c-asked"); expect(busy("c-asked")).toBe(true); state.busy.clear();
    state.queued.add("coder/c-asked"); expect(busy("c-asked")).toBe(true); state.queued.clear();
    state.handedIn.add("c-asked"); expect(busy("c-asked")).toBe(true); state.handedIn.clear();
    state.awaiting.add("c-asked"); expect(busy("c-asked")).toBe(true); state.awaiting.clear();
    expect(busy("c-asked")).toBe(false);
  });

  it("counts a speaker, a queued send and open room work in a room thread, but not work parked on the person", () => {
    const { state, watched } = world();
    const busy = () => watched.busy({ botId: "scout" }, "r-1", all);
    expect(busy()).toBe(false);
    state.roomWorking.add("r-1"); expect(busy()).toBe(true); state.roomWorking.clear();
    state.queued.add("r-1"); expect(busy()).toBe(true); state.queued.clear();
    state.nodes = [{ groupId: "g-in", threadId: "r-1", status: "waiting", cards: ["m1"] } as HandoffView];
    expect(busy()).toBe(false);
    state.nodes = [{ groupId: "g-in", threadId: "r-1", status: "running" } as HandoffView];
    expect(busy()).toBe(true);
    state.nodes = [{ groupId: "g-in", threadId: "r-1", status: "completed" } as HandoffView];
    expect(busy()).toBe(false);
  });

  it("still watches a hand-off thread its finished work archived, so that work reads as finished", () => {
    const { state, watched } = world();
    expect(watched.busy({ botId: "scout" }, "c-done", all)).toBe(false);
    state.busy.add("coder/c-done");
    expect(watched.busy({ botId: "scout" }, "c-done", all)).toBe(true);
  });

  it("knows nothing of a thread that is archived, deleted or out of sight, or once the waiting bot is gone", () => {
    const { scout, state, watched } = world();
    state.busy.add("scout/s-old");
    expect(watched.busy({ botId: "scout" }, "s-old", all)).toBeUndefined();
    expect(watched.busy({ botId: "scout" }, "r-2", all)).toBeUndefined();
    expect(watched.busy({ botId: "scout" }, "c-other", all)).toBeUndefined();
    expect(watched.busy({ botId: "scout" }, "c-filed", all)).toBeUndefined();
    expect(watched.busy({ botId: "scout" }, "s-notes", () => false)).toBeUndefined();
    expect(watched.busy({ botId: "nobody" }, "s-notes", all)).toBeUndefined();
    scout.tasks!.splice(1, 1);
    expect(watched.busy({ botId: "scout" }, "s-notes", all)).toBeUndefined();
  });
});
