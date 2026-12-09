import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { api } from "@/state/store";
import { BulkSelectBar, BulkSelectFilters, ThreadListFooter, archiveThreadsInBulk, bulkArchiveOutcome, bulkRetitleOutcome, deleteThreadsInBulk, retitleThreadsInBulk, useBulkSelect } from "./BulkSelectBar";
import { SidebarThreadRow } from "./SidebarThreadRow";

vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/state/store", () => ({ api: vi.fn() }));

const rows = [
  { threadId: "a", title: "Old chat", pinned: true },
  { threadId: "b", title: "Other chat" },
];
const noop = vi.fn();

describe("select mode rows", () => {
  const row = (extra: Record<string, unknown>) => renderToStaticMarkup(createElement(SidebarThreadRow, {
    task: { threadId: "a", title: "Old chat", ...extra }, ownerId: "bot", current: false, locale: "en",
    onSelect: noop, onRename: noop, onDelete: noop, selectMode: true, checked: true, onToggleSelect: noop,
  }));
  it("renders a checkbox row without the actions menu", () => {
    const markup = row({});
    expect(markup).toContain('role="checkbox"');
    expect(markup).toContain('aria-checked="true"');
    expect(markup).toContain('aria-label="Select Old chat"');
    expect(markup).not.toContain("Actions for");
  });
  it("marks a running thread as disabled", () => {
    expect(row({ busy: true, activity: "working" })).toContain('aria-disabled="true"');
    expect(row({})).toContain('aria-disabled="false"');
  });
  it("keeps the normal row outside select mode", () => {
    const markup = renderToStaticMarkup(createElement(SidebarThreadRow, {
      task: { threadId: "a", title: "Old chat" }, ownerId: "bot", current: false, locale: "en",
      onSelect: noop, onRename: noop, onDelete: noop,
    }));
    expect(markup).not.toContain('role="checkbox"');
    expect(markup).toContain("Actions for");
  });
});

describe("select mode controls", () => {
  it("shows the quick filters and Done", () => {
    const markup = renderToStaticMarkup(createElement(BulkSelectFilters, { rows, selected: new Set<string>(), now: 0, onChange: noop, onDone: noop }));
    for (const label of ["Select all", "Older than 30 days", "Archived", "Clear", "Done"]) expect(markup).toContain(label);
  });
  it("disables Delete with nothing selected and shows the count", () => {
    const markup = renderToStaticMarkup(createElement(BulkSelectBar, { rows, selected: new Set<string>(), freshConversation: true, onChange: noop, onDelete: noop }));
    expect(markup).toContain("0 selected");
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Delete 0</);
  });
  it("enables Delete for a selection and warns when a channel would lose every thread", () => {
    const ok = renderToStaticMarkup(createElement(BulkSelectBar, { rows, selected: new Set(["b"]), maxDeletable: 1, freshConversation: false, onChange: noop, onDelete: noop }));
    expect(ok).toContain("1 selected");
    expect(ok).not.toMatch(/<button[^>]*disabled=""[^>]*>Delete 1</);
    const over = renderToStaticMarkup(createElement(BulkSelectBar, { rows, selected: new Set(["a", "b"]), maxDeletable: 1, freshConversation: false, onChange: noop, onDelete: noop }));
    expect(over).toMatch(/<button[^>]*disabled=""[^>]*>Delete 2</);
    expect(over).toContain("A channel keeps at least one thread");
  });
  it("puts Archive to the left of Delete when onArchive is set", () => {
    const markup = renderToStaticMarkup(createElement(BulkSelectBar, {
      rows, selected: new Set(["b"]), freshConversation: false, onChange: noop, onDelete: noop, onArchive: noop,
    }));
    expect(markup).toContain("Archive 1");
    expect(markup.indexOf("Archive 1")).toBeLessThan(markup.indexOf("Delete 1"));
  });
});

describe("thread list footer", () => {
  const footer = (active: boolean, extra: Record<string, unknown>) => renderToStaticMarkup(createElement(ThreadListFooter, {
    bulk: { active, start: noop, finish: noop, forRows: () => new Set<string>(), setSelected: noop, toggle: noop, session: { current: 0 } } as ReturnType<typeof useBulkSelect>,
    rows, selected: new Set<string>(), total: 5, canShowAll: false, canSelect: false, onShowAll: noop, freshConversation: true, onDelete: noop, ...extra,
  }));
  it("offers Show all and Select threads outside select mode", () => {
    const markup = footer(false, { canShowAll: true, canSelect: true });
    expect(markup).toContain("Show all 5 threads");
    expect(markup).toContain("Select threads");
    expect(footer(false, {})).toBe("");
  });
  it("shows the delete bar in select mode", () => {
    expect(footer(true, {})).toContain("0 selected");
  });
});

describe("deleting in chunks", () => {
  it("posts each chunk to the owner's route and patches the owner after each", async () => {
    const post = vi.mocked(api);
    post.mockReset();
    post.mockResolvedValueOnce({ deleted: ["a"], refused: [], bot: { id: "bot" } });
    post.mockResolvedValueOnce({ deleted: ["b"], refused: [{ threadId: "c", reason: "busy" }], bot: { id: "bot" } });
    const ids = Array.from({ length: 250 }, (_, i) => `t${i}`);
    const dispatch = vi.fn();
    const result = await deleteThreadsInBulk({ botId: "bot" }, ids, dispatch);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0]![0]).toBe("/api/bots/bot/tasks/delete");
    expect(JSON.parse(String(post.mock.calls[1]![1]!.body)).threadIds).toHaveLength(50);
    expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual(["botPatched", "botPatched"]);
    expect(result).toEqual({ responses: [{ deleted: ["a"], refused: [], bot: { id: "bot" } }, { deleted: ["b"], refused: [{ threadId: "c", reason: "busy" }], bot: { id: "bot" } }] });
  });
  it("stops at a failed chunk and reports what already went", async () => {
    const post = vi.mocked(api);
    post.mockReset();
    post.mockResolvedValueOnce({ deleted: ["a"], refused: [], group: { id: "room" } });
    post.mockRejectedValueOnce(new Error("offline"));
    const dispatch = vi.fn();
    const result = await deleteThreadsInBulk({ groupId: "room" }, Array.from({ length: 450 }, (_, i) => `t${i}`), dispatch);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0]![0]).toBe("/api/groups/room/tasks/delete");
    expect(result.error).toBe("offline");
    expect(result.responses).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "offline" });
  });
});

describe("naming threads by content", () => {
  it("offers the button only where the list can name threads", () => {
    const bar = (onRetitle?: () => Promise<never>) => renderToStaticMarkup(createElement(BulkSelectBar, { rows, selected: new Set(["b"]), freshConversation: false, onChange: noop, onDelete: noop, onRetitle }));
    expect(bar(vi.fn())).toContain("Name by content");
    expect(bar()).not.toContain("Name by content");
  });
  it("asks for each selected thread in turn and keeps going past one that fails", async () => {
    const post = vi.mocked(api);
    post.mockReset();
    post.mockResolvedValueOnce({ title: "One" });
    post.mockRejectedValueOnce(new Error("no model"));
    post.mockResolvedValueOnce({ title: "Three" });
    const outcome = await retitleThreadsInBulk("bot", ["a", "b", "c"]);
    expect(post.mock.calls.map(([path]) => path)).toEqual(["/api/bots/bot/tasks/a/title", "/api/bots/bot/tasks/b/title", "/api/bots/bot/tasks/c/title"]);
    expect(post.mock.calls.every(([, init]) => init?.method === "POST")).toBe(true);
    expect(outcome).toEqual({ named: 2, failed: 1, error: "no model" });
    expect(bulkRetitleOutcome(outcome)).toBe("Named by content: 2. Couldn't name 1: no model");
    expect(bulkRetitleOutcome({ named: 3, failed: 0 })).toBe("Named by content: 3.");
  });
});

describe("archiving in turn", () => {
  it("PATCHes one thread at a time and merges only successful archivedAt stamps into current state", async () => {
    const post = vi.mocked(api);
    post.mockReset();
    post.mockResolvedValueOnce({ bot: { id: "bot", tasks: [{ threadId: "a", archivedAt: 1 }] } });
    post.mockRejectedValueOnce(new Error("offline"));
    post.mockResolvedValueOnce({ bot: { id: "bot", tasks: [{ threadId: "a" }, { threadId: "c", archivedAt: 3 }] } });
    const dispatch = vi.fn();
    const outcome = await archiveThreadsInBulk("bot", ["a", "b", "c"], dispatch);
    expect(post.mock.calls.map(([path]) => path)).toEqual([
      "/api/bots/bot/tasks/a",
      "/api/bots/bot/tasks/b",
      "/api/bots/bot/tasks/c",
    ]);
    expect(post.mock.calls.every(([, init]) => init?.method === "PATCH")).toBe(true);
    expect(outcome.archived).toEqual(["a", "c"]);
    expect(outcome.failed).toEqual(["b"]);
    expect(outcome.error).toBe("offline");
    expect(bulkArchiveOutcome(outcome)).toBe("Archived: 2. Couldn't archive 1: offline");
    const patched = dispatch.mock.calls[0]![0] as {
      type: string;
      tasksPartial?: true;
      bot: { tasks: { threadId: string; archivedAt?: number }[] };
    };
    expect(patched).toMatchObject({ type: "botPatched", tasksPartial: true });
    expect(patched.bot.tasks.map((task) => task.threadId).sort()).toEqual(["a", "c"]);
    expect(patched.bot.tasks.every((task) => task.archivedAt !== undefined)).toBe(true);
  });
});
