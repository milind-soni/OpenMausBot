import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SIDEBAR_VIEW, SIDEBAR_VIEW_KEY, parseSidebarView, sidebarRecency, sortSidebar } from "./sidebar-view";

describe("saved sidebar view", () => {
  it("is the list as before when nothing, or something unreadable, is saved", () => {
    for (const value of [null, "", "not json", "7", "null"]) expect(parseSidebarView(value)).toEqual(DEFAULT_SIDEBAR_VIEW);
  });

  it("keeps known choices and drops unknown ones", () => {
    expect(parseSidebarView('{"compact":true,"hidden":true,"sort":"name"}')).toEqual({ compact: true, hidden: true, sort: "name" });
    expect(parseSidebarView('{"compact":"yes","sort":"size"}')).toEqual(DEFAULT_SIDEBAR_VIEW);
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
    expect(store.readSidebarView()).toEqual({ compact: true, hidden: false, sort: "recent" });
    expect(JSON.parse(values.get(SIDEBAR_VIEW_KEY)!)).toEqual({ compact: true, hidden: false, sort: "recent" });
  });
});
