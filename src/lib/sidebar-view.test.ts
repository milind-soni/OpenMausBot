import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SIDEBAR_VIEW, SIDEBAR_VIEW_KEY, parseSidebarView, sidebarRecency, sortSidebar, sortSidebarThreads, type SidebarThreadSort } from "./sidebar-view";

describe("saved sidebar view", () => {
  it("is the list as before when nothing, or something unreadable, is saved", () => {
    for (const value of [null, "", "not json", "7", "null"]) expect(parseSidebarView(value)).toEqual(DEFAULT_SIDEBAR_VIEW);
  });

  it("keeps known choices and drops unknown ones", () => {
    expect(parseSidebarView('{"compact":true,"hidden":true,"sort":"name"}')).toEqual({ compact: true, hidden: true, sort: "name", threads: "recent" });
    expect(parseSidebarView('{"compact":"yes","sort":"size","threads":"oldest"}')).toEqual(DEFAULT_SIDEBAR_VIEW);
  });

  it("keeps the order chosen for a bot's conversations, and gives a view saved before it one the most recently active", () => {
    expect(parseSidebarView('{"threads":"unread"}').threads).toBe("unread");
    expect(parseSidebarView('{"threads":"created"}').threads).toBe("created");
    expect(parseSidebarView('{"sort":"recent"}').threads).toBe("recent");
  });
});

describe("sidebar order", () => {
  const items = [
    { name: "maya", messages: [{ at: 10 }] },
    { name: "Ada", tasks: [{ updatedAt: 30 }] },
    { name: "juno", lastAt: 20 },
    { name: "Zed", tasks: [{ updatedAt: 99, routineRunId: "run" }] },
  ];
  const names = (sort: "manual" | "recent" | "name") => sortSidebar(items, sort, (item) => item.name).map((item) => item.name);

  it("leaves the person's own order alone", () => {
    expect(sortSidebar(items, "manual", (item) => item.name)).toBe(items);
  });

  it("sorts by name whatever the case", () => {
    expect(names("name")).toEqual(["Ada", "juno", "maya", "Zed"]);
  });

  it("puts the latest conversation first and ignores automation runs", () => {
    expect(names("recent")).toEqual(["Ada", "juno", "maya", "Zed"]);
    expect(sidebarRecency(items[3]!)).toBe(0);
  });
});

describe("the order of a bot's conversations", () => {
  type Row = { threadId: string; pinned?: boolean; unread?: boolean; createdAt?: number; updatedAt?: number; lastThreadOrderAt?: number };
  // In the order the list arrives in: the last one was written in last, but by a line that does not move it.
  const threads: Row[] = [
    { threadId: "old", createdAt: 1, updatedAt: 1 },
    { threadId: "asked", createdAt: 2, updatedAt: 50, lastThreadOrderAt: 2 },
    { threadId: "answered", createdAt: 3, updatedAt: 40, lastThreadOrderAt: 40 },
    { threadId: "kept", createdAt: 4, updatedAt: 4, pinned: true },
  ];
  const order = (sort: SidebarThreadSort, list: readonly Row[] = threads) => sortSidebarThreads(list, sort).map((thread) => thread.threadId);

  it("follows the time each row shows, so a conversation with something new in it is where its time says", () => {
    expect(order("recent")).toEqual(["kept", "asked", "answered", "old"]);
  });

  it("lists the newest conversation first when asked", () => {
    expect(order("created")).toEqual(["kept", "answered", "asked", "old"]);
  });

  it("lists what is unread first, then by that time, under the pinned one", () => {
    expect(order("unread", threads.map((thread) => ({ ...thread, unread: thread.threadId === "answered" })))).toEqual(["kept", "answered", "asked", "old"]);
    expect(order("unread", [{ threadId: "a", unread: true, createdAt: 1 }, { threadId: "b", createdAt: 9 }])).toEqual(["a", "b"]);
  });

  it("leaves a row that shows no time of its own where the list had it", () => {
    const untimeless = [{ threadId: "moved", createdAt: 1, lastThreadOrderAt: 50 }, { threadId: "other", createdAt: 2, lastThreadOrderAt: 40 }, { threadId: "none", createdAt: 3 }];
    expect(order("recent", untimeless)).toEqual(["moved", "other", "none"]);
    expect(order("created", untimeless)).toEqual(["none", "other", "moved"]);
  });

  it("keeps the list's own order between two with the same time, and puts one with no time last", () => {
    const same = [{ threadId: "first", createdAt: 5 }, { threadId: "second", createdAt: 5 }, { threadId: "none", createdAt: Number.NaN }];
    expect(order("recent", same)).toEqual(["first", "second", "none"]);
    expect(sortSidebarThreads([], "created")).toEqual([]);
  });
});

describe("sidebar view store", () => {
  const values = new Map<string, string>();
  beforeEach(() => {
    vi.resetModules();
    values.clear();
    vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("saves a change on top of what is already saved", async () => {
    values.set(SIDEBAR_VIEW_KEY, '{"sort":"recent"}');
    const store = await import("./sidebar-view");
    store.setSidebarView({ compact: true });
    expect(store.readSidebarView()).toEqual({ compact: true, hidden: false, sort: "recent", threads: "recent" });
    expect(JSON.parse(values.get(SIDEBAR_VIEW_KEY)!)).toEqual({ compact: true, hidden: false, sort: "recent", threads: "recent" });
  });

  it("saves the order chosen for a bot's conversations beside the rest", async () => {
    values.set(SIDEBAR_VIEW_KEY, '{"sort":"name","threads":"created"}');
    const store = await import("./sidebar-view");
    store.setSidebarView({ threads: "unread" });
    expect(store.readSidebarView()).toEqual({ compact: false, hidden: false, sort: "name", threads: "unread" });
    expect(JSON.parse(values.get(SIDEBAR_VIEW_KEY)!)).toEqual({ compact: false, hidden: false, sort: "name", threads: "unread" });
  });
});
