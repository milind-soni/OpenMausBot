import { createElement, type ComponentProps, type MemoExoticComponent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { titleSaysMain } from "./SidebarRowMarkers";
import { archivedAside, formatUpdatedAt, mainThreadFirst, nextSnoozeExpiry, orderedSidebarThreads, orderedThreadList, partitionHelperThreads, SidebarThreadRow, sidebarArchivedThreads, stampClock, threadRowActions, threadByline, threadOpenerLabel, threadUpdatedLabel, visibleSidebarThreads } from "./SidebarThreadRow";

type ThreadRowProps = ComponentProps<typeof SidebarThreadRow>;

// Stubs useState, useRef, useEffect and useLayoutEffect (state kept across re-renders, effects never run) so the row
// renders directly and its real More button can be clicked.
const rowHooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let cursor = 0;
  const begin = (fresh: boolean) => {
    cursor = 0;
    if (fresh) slots.length = 0;
  };
  const useState = (initial: unknown): [unknown, (value: unknown) => void] => {
    const index = cursor++;
    if (index >= slots.length) slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    const setValue = (value: unknown) => {
      slots[index] = typeof value === "function" ? (value as (previous: unknown) => unknown)(slots[index]) : value;
    };
    return [slots[index], setValue];
  };
  return { begin, useState };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: rowHooks.useState as unknown as typeof actual.useState,
    useRef: ((initial: unknown) => ({ current: initial })) as unknown as typeof actual.useRef,
    useEffect: (() => undefined) as unknown as typeof actual.useEffect,
    useLayoutEffect: (() => undefined) as unknown as typeof actual.useLayoutEffect,
    useSyncExternalStore: ((_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot()) as unknown as typeof actual.useSyncExternalStore,
  };
});

const interfaceMode = vi.hoisted(() => ({ advanced: true }));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/interface-mode")>()),
  useAdvancedMode: () => interfaceMode.advanced,
}));

beforeEach(() => {
  rowHooks.begin(true);
  interfaceMode.advanced = true;
});
afterEach(() => setLocale("en"));

describe("archived chats leave the open list", () => {
  it("keeps the chat on screen, the bot's main chat, and a pinned chat in place", () => {
    const rows = [
      { threadId: "open", title: "Open" },
      { threadId: "main", title: "Main", archivedAt: 1 },
      { threadId: "pin", title: "Pin", archivedAt: 2, pinned: true },
      { threadId: "old", title: "Old", archivedAt: 3 },
      { threadId: "live", title: "Live" },
    ];
    expect(sidebarArchivedThreads(rows, "open", "main").map((task) => task.threadId)).toEqual(["old"]);
    expect(sidebarArchivedThreads(rows, "old", "main").map((task) => task.threadId)).toEqual([]);
    const aside = archivedAside(rows, "open", "main", "", false);
    expect(aside.archived.map((task) => task.threadId)).toEqual(["old"]);
    expect(rows.filter((task) => !aside.away(task)).map((task) => task.threadId)).not.toContain("old");
    expect(archivedAside(rows, "open", "main", "old", false).archived).toEqual([]);
    expect(archivedAside(rows, "open", "main", "", true).archived).toEqual([]);
  });
});

describe("sidebar thread visibility", () => {
  const tasks = Array.from({ length: 10 }, (_, index) => ({ threadId: String(index), title: `Thread ${index}`, ...(index > 7 ? { projectId: "research" } : {}) }));
  it("keeps the active and attention-needed threads visible beyond the six recent rows", () => {
    const rows = tasks.map((task) => ({ ...task, busy: task.threadId === "7", unread: task.threadId === "9" }));
    expect(visibleSidebarThreads(rows, "8").map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5", "7", "8", "9"]);
    expect(visibleSidebarThreads(rows, "8", "", [], true)).toEqual(rows);
  });

  it("keeps the bot's main thread listed whatever its state: snoozed, an idle burst lane, a thread its opener closed", () => {
    const listed = (main: object) => visibleSidebarThreads([{ threadId: "open", title: "Open" }, { threadId: "main", title: "Main", ...main }], "open", "", [], false, [], "main").map((task) => task.threadId);
    expect(listed({ snoozedUntil: Date.now() + 3_600_000 })).toEqual(["open", "main"]);
    expect(listed({ openedBy: { botId: "maus", name: "Maus", burstId: "burst" } })).toEqual(["open", "main"]);
    expect(listed({ openedBy: { botId: "atlas", name: "Atlas" }, closedBy: { botId: "atlas", name: "Atlas" } })).toEqual(["open", "main"]);
    expect(visibleSidebarThreads([{ threadId: "open", title: "Open" }, { threadId: "main", title: "Main", snoozedUntil: Date.now() + 3_600_000 }], "open").map((task) => task.threadId)).toEqual(["open"]);
  });

  it("keeps the bot's main thread listed when it is older than the six recent rows", () => {
    expect(visibleSidebarThreads(tasks, "0", "", [], false, [], "9").map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5", "9"]);
    expect(visibleSidebarThreads(tasks, "0").map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5"]);
  });

  it("leaves a burst's parts to its card, unless one is open or needs the person", () => {
    const openedBy = { botId: "b", name: "Bot", at: 1, burstId: "run-1" };
    const parts = [{ threadId: "quiet", title: "Quiet", openedBy }, { threadId: "open", title: "Open", openedBy }, { threadId: "asks", title: "Asks", openedBy, unread: true }];
    expect(visibleSidebarThreads(parts, "open").map((task) => task.threadId).sort()).toEqual(["asks", "open"]);
    expect(visibleSidebarThreads(parts, "open", "", [], true)).toEqual(parts);
  });
  it("searches folder names and historical thread titles without the recent-row limit", () => {
    expect(visibleSidebarThreads(tasks, "0", " RESEARCH ", [{ id: "research", name: "Research" }]).map((task) => task.threadId)).toEqual(["8", "9"]);
    expect(visibleSidebarThreads(tasks, "0", "thread 9").map((task) => task.threadId)).toEqual(["9"]);
    expect(visibleSidebarThreads(tasks, "0", "missing")).toEqual([]);
  });
  it("shows only each routine's newest run by default; older runs stay under Show all", () => {
    const rows = [
      { threadId: "chat", title: "Chat", createdAt: 50 },
      ...[40, 30, 20].map((at) => ({ threadId: `daily-${at}`, title: "Daily brief", createdAt: at })),
      { threadId: "weekly-10", title: "Weekly", createdAt: 10 },
      { threadId: "daily-5", title: "Daily brief", createdAt: 5, unread: true },
    ];
    const runs = [...[40, 30, 20, 5].map((at) => ({ routineId: "daily", threadId: `daily-${at}`, createdAt: at })), { routineId: "weekly", threadId: "weekly-10", createdAt: 10 }, { routineId: "room", createdAt: 60 }];
    expect(visibleSidebarThreads(rows, "chat", "", [], false, runs).map((task) => task.threadId)).toEqual(["chat", "daily-40", "weekly-10", "daily-5"]);
    expect(visibleSidebarThreads(rows, "daily-20", "", [], false, runs).map((task) => task.threadId)).toEqual(["chat", "daily-40", "daily-20", "weekly-10", "daily-5"]);
    expect(visibleSidebarThreads(rows, "chat", "", [], true, runs)).toEqual(rows);
    expect(visibleSidebarThreads(rows, "chat", "daily", [], false, runs)).toHaveLength(4);
    expect(visibleSidebarThreads(rows, "chat").map((task) => task.threadId)).toEqual(rows.map((task) => task.threadId));
  });
  it("picks a routine's newest run by when it started, not by when it last replied", () => {
    // Run A started at 10 and finished at 50; run B started at 30 and finished at 35. A sorts first in the list.
    const rows = [{ threadId: "run-a", title: "Daily brief", createdAt: 10, lastThreadOrderAt: 50 }, { threadId: "run-b", title: "Daily brief", createdAt: 30, lastThreadOrderAt: 35 }];
    const runs = [{ routineId: "daily", threadId: "run-a", createdAt: 10 }, { routineId: "daily", threadId: "run-b", createdAt: 30 }];
    expect(visibleSidebarThreads(rows, "", "", [], false, runs).map((task) => task.threadId)).toEqual(["run-b"]);
    expect(visibleSidebarThreads([{ ...rows[0] }, { ...rows[1], archivedAt: 40 }], "", "", [], false, runs).map((task) => task.threadId)).toEqual(["run-a"]);
  });
  it("falls back to the next run when the newest run is closed or snoozed and needs nothing", () => {
    const rows = [{ threadId: "run-a", title: "Daily brief", createdAt: 10 }, { threadId: "run-b", title: "Daily brief", createdAt: 30 }];
    const runs = [{ routineId: "daily", threadId: "run-a", createdAt: 10 }, { routineId: "daily", threadId: "run-b", createdAt: 30 }];
    const ids = (newest: Partial<Parameters<typeof visibleSidebarThreads>[0][number]>) => visibleSidebarThreads([rows[0], { ...rows[1], ...newest }], "", "", [], false, runs).map((task) => task.threadId);
    expect(ids({ closedBy: { botId: "bot-a", name: "Ada", at: 1 } })).toEqual(["run-a"]);
    expect(ids({ snoozedUntil: Date.now() + 60_000 })).toEqual(["run-a"]);
    expect(ids({ closedBy: { botId: "bot-a", name: "Ada", at: 1 }, unread: true })).toEqual(["run-b"]);
  });
  it("keeps queued older threads visible", () => {
    const rows = tasks.map((task) => ({ ...task, queued: task.threadId === "9" }));
    expect(visibleSidebarThreads(rows, "0").map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5", "9"]);
  });
  it("never hides an older approval just because its busy flag is false", () => {
    const rows = tasks.map((task) => ({ ...task, busy: false, activity: task.threadId === "9" ? "waiting-on-you" as const : "idle" as const }));
    expect(visibleSidebarThreads(rows, "0").map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5", "9"]);
  });
  it("shows Queued only for idle threads, preserving Working and Waiting", () => {
    const render = (busy = false, activity?: "waiting-on-you") => renderToStaticMarkup(createElement(SidebarThreadRow, {
      task: { threadId: "queued", title: "Next job", queued: true, busy, activity },
      ownerId: "scout",
      current: false, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
    }));
    expect(render()).toContain("Next job · Queued");
    expect(render(true)).toContain("Next job · Working");
    expect(render(true)).not.toContain("Queued");
    expect(render(true, "waiting-on-you")).toContain("Next job · Waiting");
    expect(render(true, "waiting-on-you")).not.toContain("Queued");
  });
});

describe("threads waiting on a teammate", () => {
  const render = (task: ThreadRowProps["task"], props: Partial<ThreadRowProps> = {}) =>
    renderToStaticMarkup(createElement(SidebarThreadRow, {
      task, ownerId: "scout", current: false, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en", ...props,
    }));
  it("shows the wait as a quiet label over the busy paint, never the work spinner", () => {
    const markup = render({ threadId: "dispatch", title: "Dispatch", waitingForTeammates: true, busy: true, activity: "working" });
    expect(markup).toContain('title="Dispatch · Waiting on teammate"');
    expect(markup).toContain('aria-label="Waiting on teammate"');
    expect(markup).not.toContain("animate-spin");
  });
  it("keeps an older waiting thread visible past the six recent rows", () => {
    const rows = Array.from({ length: 9 }, (_, index) => ({ threadId: String(index), title: `Thread ${index}` }));
    const waiting = [...rows, { threadId: "dispatch", title: "Dispatch", waitingForTeammates: true as const, busy: false }];
    expect(visibleSidebarThreads(waiting, "0").map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5", "dispatch"]);
  });
  it("surfaces the live activity label the chat pane derives while the row works", () => {
    const markup = render({ threadId: "live", title: "Live work", busy: true, activity: "working" }, { activityLabel: "Reading a file" });
    expect(markup).toContain('title="Live work · Reading a file"');
    expect(markup).toContain('aria-label="Reading a file"');
  });
});

describe("the main thread's mark", () => {
  const mark = (task: ThreadRowProps["task"], props: Partial<ThreadRowProps> = {}) => renderToStaticMarkup(createElement(SidebarThreadRow, {
    task, ownerId: "scout", current: false, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en", main: true, ...props,
  })).match(/<span role="img" data-main-thread-mark=""[^>]*>.*?<\/span>/)?.[0] ?? "";
  const word = (html: string) => html.replace(/<[^>]+>/g, "");
  it("is just the star when the thread's title already says Main", () => {
    expect(mark({ threadId: "main", title: "Main" })).toContain('aria-label="Main thread"');
    expect(word(mark({ threadId: "main", title: "Main" }))).toBe("");
    expect(word(mark({ threadId: "main", title: " main " }))).toBe("");
    expect(word(mark({ threadId: "main", title: "Main" }, { panel: true }))).toBe("");
    expect(word(mark({ threadId: "main", title: "Plans" }))).toBe("Main");
  });
  it("drops the word in a language whose default title and mark word differ", () => {
    for (const locale of ["de", "zh", "id"]) {
      setLocale(locale);
      expect(word(mark({ threadId: "main", title: "Main" }, { locale }))).toBe("");
    }
  });
  it("keeps the word when a message preview stands in for an untitled thread", () => {
    expect(word(mark({ threadId: "main", title: "New thread" }, { preview: "Main" }))).not.toBe("");
  });
});

describe("titleSaysMain", () => {
  it("matches the stored default, both of a language's words and a person's own Main, ignoring case and spaces", () => {
    expect(titleSaysMain("Main")).toBe(true);
    expect(titleSaysMain("  MAIN ")).toBe(true);
    expect(titleSaysMain("Plans")).toBe(false);
    setLocale("zh");
    expect(titleSaysMain(t("task.mainThread"))).toBe(true);
    expect(titleSaysMain(t("sidebar.threads.main"))).toBe(true);
  });
});

describe("threads a bot opened", () => {
  const openedBy = { botId: "scout", name: "Scout", at: 5 };
  const render = (task: ThreadRowProps["task"]) => renderToStaticMarkup(createElement(SidebarThreadRow, {
    task, ownerId: "scout", current: false, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
  }));
  it("says who opened the thread in plain words, and nothing for the person's own", () => {
    expect(threadOpenerLabel({ openedBy })).toBe("opened by Scout");
    expect(threadOpenerLabel({})).toBeNull();
    expect(threadOpenerLabel({ openedBy: { ...openedBy, name: "  " } })).toBeNull();
  });
  it("shows the opener quietly under the title without changing the row's name or status", () => {
    const markup = render({ threadId: "qa", title: "QA PR 245", openedBy, activity: "waiting-on-you" });
    expect(markup).toContain("opened by Scout");
    expect(markup).toContain('title="QA PR 245 · Waiting"');
    expect(markup.indexOf("QA PR 245")).toBeLessThan(markup.indexOf("opened by Scout"));
    expect(render({ threadId: "own", title: "Quick question" })).not.toContain("opened by");
  });
  it("gives a bot-opened thread the same waiting and unread signals as any other", () => {
    const waiting = render({ threadId: "qa", title: "QA PR 245", openedBy, activity: "waiting-on-you", unread: true });
    expect(waiting).toContain('title="QA PR 245 · Waiting · Unread"');
    expect(waiting).toContain(">Waiting</span>");
    expect(waiting).toContain('aria-label="Unread"');
    expect(waiting).toContain("opened by Scout");
    const rows = Array.from({ length: 9 }, (_, index) => ({ threadId: String(index), title: `Thread ${index}` }));
    const opened = [...rows, { threadId: "qa", title: "QA PR 245", openedBy, activity: "waiting-on-you" as const, busy: false }];
    expect(visibleSidebarThreads(opened, "0").map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5", "qa"]);
  });
});

describe("snoozed threads", () => {
  const rows = Array.from({ length: 9 }, (_, index) => ({ threadId: String(index), title: `Thread ${index}` }));
  it("never strands an approval: a snoozed thread that is waiting on the person stays visible", () => {
    const snoozed = [...rows, { threadId: "approval", title: "Approve deploy", snoozedUntil: 0, activity: "waiting-on-you" as const, busy: false }];
    expect(visibleSidebarThreads(snoozed, "0").map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5", "approval"]);
  });
  it("folds an idle snoozed thread out of the default list while show-all and search still list it", () => {
    const withSnoozed = [{ ...rows[0], snoozedUntil: Date.now() + 3_600_000 }, ...rows.slice(1)];
    expect(visibleSidebarThreads(withSnoozed, "8").map((task) => task.threadId)).toEqual(["1", "2", "3", "4", "5", "6", "8"]);
    expect(visibleSidebarThreads(withSnoozed, "8", "", [], true)).toEqual(withSnoozed);
    expect(visibleSidebarThreads(withSnoozed, "8", "thread 0").map((task) => task.threadId)).toEqual(["0"]);
  });
  it("treats snoozedUntil: 0 as snoozed — presence, not truthiness — and says so in the byline", () => {
    const sentinel = [{ ...rows[0], snoozedUntil: 0 }, ...rows.slice(1)];
    expect(visibleSidebarThreads(sentinel, "8").map((task) => task.threadId)).toEqual(["1", "2", "3", "4", "5", "6", "8"]);
    expect(threadByline({ snoozedUntil: 0 })).toBe("Snoozed");
    expect(threadByline({ archivedAt: 5, snoozedUntil: 0 })).toBe("Archived");
    expect(threadByline({})).toBeNull();
  });
  it("wakes a timed snooze once its moment passes, without waiting for a fresh snapshot", () => {
    const now = Date.now();
    const expired = [{ ...rows[0], snoozedUntil: now - 1 }, ...rows.slice(1)];
    expect(visibleSidebarThreads(expired, "8").map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5", "8"]);
    expect(threadByline({ snoozedUntil: now - 1 })).toBeNull();
    expect(visibleSidebarThreads([{ ...rows[0], snoozedUntil: now + 3_600_000 }, ...rows.slice(1)], "8").map((task) => task.threadId)).toEqual(["1", "2", "3", "4", "5", "6", "8"]);
  });
  it("schedules the next wake at the soonest future timed snooze, skipping the sentinel and the past", () => {
    const now = Date.now();
    expect(nextSnoozeExpiry([{ snoozedUntil: 0 }, { snoozedUntil: now - 1 }, { snoozedUntil: now + 3_600_000 }, { snoozedUntil: now + 60_000 }, {}], now)).toBe(now + 60_000);
    expect(nextSnoozeExpiry([{ snoozedUntil: 0 }, { snoozedUntil: now - 1 }], now)).toBeUndefined();
  });
});

describe("threads a bot closed", () => {
  const openedBy = { botId: "pm", name: "Parker", at: 5 };
  const closedBy = { botId: "pm", name: "Parker", at: 9 };
  const render = (task: ThreadRowProps["task"], current = false) => renderToStaticMarkup(createElement(SidebarThreadRow, {
    task, ownerId: "pm", current, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
  }));
  it("folds closed threads out of the default list without spending the six recent rows on them", () => {
    const helpers = Array.from({ length: 3 }, (_, index) => ({ threadId: `h${index}`, title: `Helper ${index}`, openedBy, closedBy }));
    const own = Array.from({ length: 8 }, (_, index) => ({ threadId: String(index), title: `Thread ${index}` }));
    expect(visibleSidebarThreads([...helpers, ...own], "0").map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5"]);
    expect(visibleSidebarThreads([...helpers, ...own], "0", "", [], true)).toHaveLength(11);
    expect(visibleSidebarThreads([...helpers, ...own], "0", "helper 1").map((task) => task.threadId)).toEqual(["h1"]);
  });
  it("keeps a closed thread on screen while the person is in it or it has something new", () => {
    const rows = [
      { threadId: "current", title: "Reading it", closedBy },
      { threadId: "unread", title: "Answered again", closedBy, unread: true },
      { threadId: "busy", title: "Picked back up", closedBy, busy: true },
      { threadId: "quiet", title: "Done", closedBy },
    ];
    expect(visibleSidebarThreads(rows, "current").map((task) => task.threadId)).toEqual(["current", "unread", "busy"]);
  });
  it("says who closed it under the title, dims the row, and says Closed in the tooltip", () => {
    expect(threadByline({ openedBy, closedBy: { ...closedBy, name: "Scout" } })).toBe("closed by Scout");
    expect(threadByline({ openedBy })).toBe("opened by Parker");
    expect(threadByline({})).toBeNull();
    const markup = render({ threadId: "h", title: "Helper 1", openedBy, closedBy });
    expect(markup).toContain("closed by Parker");
    expect(markup).not.toContain("opened by");
    expect(markup).toContain('title="Helper 1 · Closed"');
    expect(markup).toContain('text-ink-tertiary">Helper 1</span>');
    expect(render({ threadId: "h", title: "Helper 1", closedBy, busy: true })).toContain('title="Helper 1 · Working"');
    expect(render({ threadId: "h", title: "Helper 1", closedBy }, true)).not.toContain('text-ink-tertiary">Helper 1</span>');
  });
});

describe("formatUpdatedAt", () => {
  it("uses the app and browser locale and runtime timezone, and skips a missing stamp", () => {
    setLocale("en");
    vi.stubGlobal("navigator", { language: "en-GB" });
    try {
      const at = Date.UTC(2026, 0, 15, 0, 30);
      expect(formatUpdatedAt(at)).toBe(new Date(at).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }));
      expect(formatUpdatedAt(0)).toBe("");
      expect(formatUpdatedAt(Number.NaN)).toBe("");
      const markup = renderToStaticMarkup(createElement(SidebarThreadRow, {
        task: { threadId: "t", title: "Notes", updatedAt: at },
        ownerId: "b", current: false, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
      }));
      expect(markup).toContain(formatUpdatedAt(at));
      expect(markup).toContain(new Date(at).toISOString());
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("threadUpdatedLabel", () => {
  const now = Date.UTC(2026, 8, 25, 12, 0, 0);
  const label = (ageMs: number) => threadUpdatedLabel(now - ageMs, now);

  it("sharpens the newest work, then falls back to the absolute date past a week", () => {
    expect(label(10_000)).toBe("just now");
    expect(label(44_000)).toBe("just now");
    expect(label(5 * 60_000)).toBe("5 min ago");
    expect(label(59 * 60_000)).toBe("59 min ago");
    expect(label(3 * 3_600_000)).toBe("3 h ago");
    expect(label(26 * 3_600_000)).toBe("yesterday");
    expect(label(2 * 86_400_000)).toBe("2 d ago");
    expect(label(6 * 86_400_000)).toBe("6 d ago");
    expect(label(7 * 86_400_000)).toBe(formatUpdatedAt(now - 7 * 86_400_000));
  });

  it("keeps the seventh day relative until a full week has elapsed", () => {
    expect(label(6 * 86_400_000 + 12 * 3_600_000)).toBe("7 d ago");
  });

  it("keeps a same-day update in the hour tier until a full day has elapsed", () => {
    const morning = Date.UTC(2026, 8, 25, 0, 15, 0);
    const night = Date.UTC(2026, 8, 25, 23, 45, 0);
    expect(threadUpdatedLabel(morning, night)).toBe("24 h ago");
  });

  it("gives a row the clock exactly while its label reads relative", () => {
    const halfPastSix = 6 * 86_400_000 + 12 * 3_600_000;
    expect(stampClock(now - halfPastSix, now)).toBe(now);
    expect(stampClock(now - 7 * 86_400_000, now)).toBeUndefined();
    expect(stampClock(0, now)).toBeUndefined();
    expect(stampClock(now - 60_000, Number.NaN)).toBeUndefined();
    expect(threadUpdatedLabel(now - 60_000, Number.NaN)).toBe(formatUpdatedAt(now - 60_000));
  });

  it("skips a missing stamp and clamps a future clock to just now", () => {
    expect(threadUpdatedLabel(0, now)).toBe("");
    expect(threadUpdatedLabel(Number.NaN, now)).toBe("");
    expect(label(-30_000)).toBe("just now");
  });

  it("renders relative on the row while the tooltip and the ISO stamp stay absolute", () => {
    const at = Date.now() - 5 * 60_000;
    const markup = renderToStaticMarkup(createElement(SidebarThreadRow, {
      task: { threadId: "t", title: "Notes", updatedAt: at },
      ownerId: "b", current: false, now: Date.now(), onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
    }));
    expect(markup).toContain("5 min ago");
    expect(markup).toContain(`title="Notes · ${formatUpdatedAt(at)}"`);
    expect(markup).toContain(`dateTime="${new Date(at).toISOString()}"`);
  });

  it("keeps the absolute date when no shared clock is supplied", () => {
    const at = Date.now() - 5 * 60_000;
    const markup = renderToStaticMarkup(createElement(SidebarThreadRow, {
      task: { threadId: "t", title: "Notes", updatedAt: at },
      ownerId: "b", current: false, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
    }));
    expect(markup).toContain(`>${formatUpdatedAt(at)}<`);
  });

  it("translates through the locale catalog", () => {
    setLocale("pt-br");
    expect(threadUpdatedLabel(now - 5 * 60_000, now)).toBe("há 5 min");
    expect(threadUpdatedLabel(now - 26 * 3_600_000, now)).toBe("ontem");
  });
});

describe("thread title direction", () => {
  const now = Date.UTC(2026, 8, 25, 12, 0, 0);
  const row = (title: string, openedBy?: { botId: string; name: string; at: number }) => renderToStaticMarkup(createElement(SidebarThreadRow, {
    task: { threadId: "t", title, updatedAt: now - 2 * 3_600_000, ...(openedBy ? { openedBy } : {}) },
    ownerId: "b", current: false, now, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
  }));
  const titleSpan = (markup: string, title: string) => {
    const match = markup.match(new RegExp(`<span dir="auto" class="([^"]*)">${title}</span>`));
    expect(match).not.toBeNull();
    return match?.[1] ?? "";
  };

  it("renders the title with dir=auto and leaves the time a fixed column", () => {
    const arabic = "انسخ محتوى الذكاء الاصطناعي وصمم منشورات";
    const arabicClass = titleSpan(row(arabic), arabic);
    const englishClass = titleSpan(row("New thread"), "Untitled chat");
    const withByline = titleSpan(row("QA PR 245", { botId: "scout", name: "Scout", at: 1 }), "QA PR 245");
    for (const classes of [arabicClass, englishClass, withByline]) {
      expect(classes).toContain("min-w-0");
      expect(classes).toContain("flex-1");
      expect(classes).toContain("max-w-max");
      expect(classes).toContain("truncate");
    }
    expect(row("New thread")).toMatch(/<time [^>]*class="[^"]*\bshrink-0\b[^"]*"/);
    expect(row(arabic)).not.toContain("<button dir=");
  });
});

describe("orderedThreadList", () => {
  const task = (threadId: string, over: Record<string, unknown> = {}) => ({
    threadId,
    title: threadId,
    createdAt: 1,
    ...over,
  });

  it("pins first, then newest ordering message, and keeps equal stamps in stored order", () => {
    const ordered = orderedThreadList([
      task("old", { lastThreadOrderAt: 10 }),
      task("pinned-old", { pinned: true, lastThreadOrderAt: 5 }),
      task("new", { lastThreadOrderAt: 30 }),
      task("pinned-new", { pinned: true, lastThreadOrderAt: 20 }),
      task("tie-b", { lastThreadOrderAt: 10 }),
    ]);
    expect(ordered.map((item) => item.threadId)).toEqual(["pinned-new", "pinned-old", "new", "old", "tie-b"]);
  });

  it("does not let waiting or working outrank a newer idle thread", () => {
    const ordered = orderedThreadList([
      task("waiting", { lastThreadOrderAt: 1, activity: "waiting-on-you" }),
      task("fresh", { lastThreadOrderAt: 5 }),
    ]);
    expect(ordered.map((item) => item.threadId)).toEqual(["fresh", "waiting"]);
  });

  it("uses createdAt when the thread has never been updated", () => {
    const ordered = orderedThreadList([
      task("created-early", { createdAt: 1 }),
      task("created-late", { createdAt: 4 }),
    ]);
    expect(ordered.map((item) => item.threadId)).toEqual(["created-late", "created-early"]);
  });

  it("ignores running activity when sorting threads", () => {
    const ordered = orderedThreadList([
      task("bot-active", { updatedAt: 100, lastThreadOrderAt: 10 }),
      task("user-active", { updatedAt: 80, lastThreadOrderAt: 50 }),
    ]);
    expect(ordered.map((item) => item.threadId)).toEqual(["user-active", "bot-active"]);
  });

  it("orders a reply completed at 120 above a person message at 110, retaining its display time of 100", () => {
    const ordered = orderedThreadList([
      task("person", { updatedAt: 110, lastThreadOrderAt: 110 }),
      task("reply", { updatedAt: 100, lastThreadOrderAt: 120 }),
    ]);
    expect(ordered.map((item) => item.threadId)).toEqual(["reply", "person"]);
    expect(ordered[0]).toMatchObject({ updatedAt: 100 });
  });
});

describe("mainThreadFirst", () => {
  it("leads with the bot's main thread, above a pinned one, and leaves a list without it as it is", () => {
    const tasks = [{ threadId: "pinned", pinned: true }, { threadId: "new" }, { threadId: "main" }];
    expect(mainThreadFirst(tasks, "main").map((task) => task.threadId)).toEqual(["main", "pinned", "new"]);
    expect(mainThreadFirst(tasks, "gone")).toBe(tasks);
    expect(mainThreadFirst(tasks)).toBe(tasks);
  });
});

describe("orderedSidebarThreads", () => {
  const task = (threadId: string, over: Record<string, unknown> = {}) => ({
    threadId,
    title: threadId,
    busy: false,
    ...over,
  });

  it("floats attention tiers above idle threads and keeps idle stored order", () => {
    const ordered = orderedSidebarThreads([
      task("idle-a"),
      task("unread", { unread: true }),
      task("idle-b"),
      task("working", { busy: true }),
      task("idle-c"),
    ], "none");
    expect(ordered.map((t) => t.threadId)).toEqual(["working", "unread", "idle-a", "idle-b", "idle-c"]);
  });

  it("ranks waiting-on-you above working, and queued above unread", () => {
    const ordered = orderedSidebarThreads([
      task("unread", { unread: true }),
      task("queued", { queued: true }),
      task("working", { activity: "working" }),
      task("waiting", { activity: "waiting-on-you" }),
    ], "none");
    expect(ordered.map((t) => t.threadId)).toEqual(["waiting", "working", "queued", "unread"]);
  });

  it("keeps a teammate wait between working and queued even over the busy paint", () => {
    const ordered = orderedSidebarThreads([
      task("queued", { queued: true }),
      task("wait", { busy: true, activity: "working", waitingForTeammates: true }),
      task("work", { busy: true, activity: "working" }),
    ], "none");
    expect(ordered.map((t) => t.threadId)).toEqual(["work", "wait", "queued"]);
  });

  it("keeps the thread being looked at above idle threads but below attention tiers", () => {
    const ordered = orderedSidebarThreads([
      task("idle"),
      task("active"),
      task("waiting", { activity: "waiting-on-you" }),
    ], "active");
    expect(ordered.map((t) => t.threadId)).toEqual(["waiting", "active", "idle"]);
  });

  it("is stable within a tier", () => {
    const ordered = orderedSidebarThreads([
      task("unread-b", { unread: true }),
      task("unread-a", { unread: true }),
    ], "none");
    expect(ordered.map((t) => t.threadId)).toEqual(["unread-b", "unread-a"]);
  });
});

describe("archived threads", () => {
  it("keeps running archived chats in the expanded tree until they settle", () => {
    const rows = [
      { threadId: "busy", title: "Busy", archivedAt: 1, busy: true },
      { threadId: "working", title: "Working", archivedAt: 2, activity: "working" as const },
      { threadId: "done", title: "Done", archivedAt: 3 },
    ];
    const aside = archivedAside(rows, "other", undefined, "", false);
    expect(aside.archived.map((task) => task.threadId)).toEqual(["done"]);
    const listed = rows.filter((task) => !aside.away(task));
    expect(visibleSidebarThreads(listed, "other").map((task) => task.threadId).sort()).toEqual(["busy", "working"]);
  });
  const render = (task: ThreadRowProps["task"]) => renderToStaticMarkup(createElement(SidebarThreadRow, {
    task, ownerId: "scout", current: false, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
  }));
  it("keeps the six newest open threads, and does not spend those slots on a pin", () => {
    const rows = [
      { threadId: "old-open", title: "Old", createdAt: 1, lastThreadOrderAt: 1 },
      { threadId: "newer", title: "Newer", createdAt: 2, lastThreadOrderAt: 50 },
      { threadId: "mid", title: "Mid", createdAt: 3, lastThreadOrderAt: 40 },
      { threadId: "also", title: "Also", createdAt: 4, lastThreadOrderAt: 30 },
      { threadId: "fourth", title: "Fourth", createdAt: 5, lastThreadOrderAt: 20 },
      { threadId: "fifth", title: "Fifth", createdAt: 6, lastThreadOrderAt: 15 },
      { threadId: "sixth", title: "Sixth", createdAt: 7, lastThreadOrderAt: 12 },
      { threadId: "pinned-closed", title: "Pinned", createdAt: 8, updatedAt: 2, pinned: true, closedBy: { botId: "b", name: "Scout", at: 2 } },
    ];
    expect(visibleSidebarThreads(rows, "none").map((task) => task.threadId)).toEqual([
      "pinned-closed", "newer", "mid", "also", "fourth", "fifth", "sixth",
    ]);
  });
  it("keeps inactive archived threads out of the default list even when they need the person", () => {
    const rows = [
      { threadId: "0", title: "Current work" },
      { threadId: "1", title: "Put away", archivedAt: 5 },
      { threadId: "2", title: "Needs you", archivedAt: 5, activity: "waiting-on-you" as const, busy: false },
      { threadId: "3", title: "Working", archivedAt: 5, busy: true },
      { threadId: "4", title: "New reply", archivedAt: 5, unread: true },
      { threadId: "5", title: "Queued", archivedAt: 5, queued: true },
      { threadId: "6", title: "Teammates", archivedAt: 5, waitingForTeammates: true },
    ];
    expect(visibleSidebarThreads(rows, "0").map((task) => task.threadId)).toEqual(["0", "3"]);
    expect(visibleSidebarThreads(rows, "0", "", [], true).map((task) => task.threadId)).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
    expect(visibleSidebarThreads(rows, "0", "put away").map((task) => task.threadId)).toEqual(["1"]);
  });
  it("shows an archived thread while it is the open one", () => {
    const rows = [
      { threadId: "0", title: "Current work" },
      { threadId: "1", title: "Put away", archivedAt: 5 },
    ];
    expect(visibleSidebarThreads(rows, "1").map((task) => task.threadId)).toEqual(["0", "1"]);
  });
  it("says Archived under the title and dims the row, behind any live status", () => {
    expect(threadByline({ archivedAt: 5 })).toBe("Archived");
    expect(threadByline({ openedBy: { botId: "scout", name: "Scout", at: 1 }, archivedAt: 5 })).toBe("Archived");
    expect(threadByline({ openedBy: { botId: "scout", name: "Scout", at: 1 } })).toBe("opened by Scout");
    expect(threadByline({ openedBy: { botId: "scout", name: "Scout", at: 1 }, archivedAt: 5, closedBy: { botId: "pm", name: "Parker", at: 2 } })).toBe("closed by Parker");
    const markup = render({ threadId: "1", title: "Put away", archivedAt: 5 });
    expect(markup).toContain("Archived");
    expect(markup).toContain('text-ink-tertiary">Put away</span>');
    expect(render({ threadId: "1", title: "Put away", archivedAt: 5, busy: true })).toContain('title="Put away · Working · Archived"');
  });
  it("treats archivedAt: 0 as archived, because zero is a valid timestamp at the API boundary", () => {
    const rows = [
      { threadId: "0", title: "Current work" },
      { threadId: "1", title: "Put away", archivedAt: 0 },
    ];
    expect(visibleSidebarThreads(rows, "0").map((task) => task.threadId)).toEqual(["0"]);
    expect(threadByline({ archivedAt: 0 })).toBe("Archived");
    expect(render({ threadId: "1", title: "Put away", archivedAt: 0 })).toContain("Archived");
  });
});

type RowTask = ThreadRowProps["task"];
type RowProps = { children?: unknown; [key: string]: unknown };
type RowNode = { $$typeof?: unknown; type?: unknown; props?: RowProps; children?: unknown };

const renderRow = (task: RowTask, ownerId: string, fresh = true, extra: Partial<ThreadRowProps> = {}): RowNode => {
  rowHooks.begin(fresh);
  const row = (SidebarThreadRow as MemoExoticComponent<(props: ThreadRowProps) => ReactNode>).type;
  return row({ task, ownerId, current: false, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en", ...extra }) as RowNode;
};

const walk = (node: unknown, visit: (element: RowNode) => void): void => {
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  if (!node || typeof node !== "object") return;
  const element = node as RowNode;
  if (element.$$typeof !== undefined || element.type !== undefined) visit(element);
  walk(element.props?.children ?? element.children, visit);
};

const textOf = (node: unknown): string => {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (!node || typeof node !== "object") return "";
  const element = node as RowNode;
  return textOf(element.props?.children ?? element.children);
};

const buttonWithLabel = (tree: RowNode, label: string) => {
  let found: RowNode | undefined;
  walk(tree, (element) => {
    if (!found && element.type === "button" && textOf(element).includes(label)) found = element;
  });
  return found;
};

const moreMenuButton = (tree: RowNode) => {
  let found: RowNode | undefined;
  walk(tree, (element) => {
    if (!found && element.props && "aria-expanded" in element.props) found = element;
  });
  return found;
};

describe("Copy link", () => {
  it("writes the exact canonical link for the row's owner to the clipboard", () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("document", { body: { nodeType: 1 } });
    const rows = [
      { task: { threadId: "qa-245", title: "QA PR 245" }, ownerId: "scout", link: "openmausbot://thread/qa-245?bot=scout" },
      { task: { threadId: "monday-1", title: "Monday plan" }, ownerId: "standup", link: "openmausbot://thread/monday-1?bot=standup" },
    ];
    for (const { task, ownerId, link } of rows) {
      const closed = renderRow(task, ownerId);
      expect(buttonWithLabel(closed, "Copy link")).toBeUndefined();
      const more = moreMenuButton(closed);
      expect(more?.props).toBeDefined();
      const openMenu = more!.props!.onClick as (event: unknown) => void;
      openMenu({ currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 200 }) } });
      const menu = renderRow(task, ownerId, false);
      const copy = buttonWithLabel(menu, "Copy link");
      expect(copy).toBeDefined();
      expect(textOf(copy)).toContain("Copy link");
      (copy!.props!.onClick as () => void)();
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(link);
      writeText.mockClear();
    }
    vi.unstubAllGlobals();
  });
});

describe("Refresh permissions", () => {
  const openMenu = (tree: RowNode) => {
    (moreMenuButton(tree)!.props!.onClick as (event: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 200 }) } });
  };

  it("is offered only when the row can refresh, and stays disabled while the thread is working", () => {
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("document", { body: { nodeType: 1 } });
    const task = { threadId: "t1", title: "Fix the login" };
    openMenu(renderRow(task, "scout"));
    expect(buttonWithLabel(renderRow(task, "scout", false), "Refresh permissions")).toBeUndefined();

    const onRefreshPermissions = vi.fn();
    openMenu(renderRow(task, "scout", true, { onRefreshPermissions }));
    const offered = buttonWithLabel(renderRow(task, "scout", false, { onRefreshPermissions }), "Refresh permissions");
    expect(offered?.props?.disabled).toBe(false);
    expect(offered?.props?.title).toBe("Apply this bot's current approval level and saved approvals to this thread. Other threads stay as they are.");
    (offered!.props!.onClick as () => void)();
    expect(onRefreshPermissions).toHaveBeenCalledTimes(1);

    const working = { ...task, activity: "working" as const };
    openMenu(renderRow(working, "scout", true, { onRefreshPermissions }));
    const busy = buttonWithLabel(renderRow(working, "scout", false, { onRefreshPermissions }), "Refresh permissions");
    expect(busy?.props?.disabled).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe("Regenerate title", () => {
  it("is in every bot thread menu, with automatic titles on or off, and asks for that thread", () => {
    const dispatch = vi.fn();
    const settled = vi.fn();
    threadRowActions("scout", dispatch).onRegenerateTitle({ threadId: "t1" }, settled);
    expect(dispatch).toHaveBeenCalledWith({ type: "regenerateTaskTitle", botId: "scout", threadId: "t1", onSettled: settled });
  });

  const openMenu = (tree: RowNode) => {
    (moreMenuButton(tree)!.props!.onClick as (event: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 200 }) } });
  };

  it("is offered next to Rename only when the caller can regenerate titles", () => {
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("document", { body: { nodeType: 1 } });
    const task = { threadId: "t1", title: "Fix the login" };
    openMenu(renderRow(task, "scout"));
    const plain = renderRow(task, "scout", false);
    expect(buttonWithLabel(plain, "Rename thread")).toBeDefined();
    expect(buttonWithLabel(plain, "Regenerate title")).toBeUndefined();

    const onRegenerateTitle = vi.fn();
    openMenu(renderRow(task, "scout", true, { onRegenerateTitle }));
    const offered = buttonWithLabel(renderRow(task, "scout", false, { onRegenerateTitle }), "Regenerate title");
    expect(offered?.props?.disabled).toBe(false);
    vi.unstubAllGlobals();
  });

  it("shows Regenerating… and stays disabled until the request settles", () => {
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("document", { body: { nodeType: 1 } });
    const task = { threadId: "t1", title: "Fix the login" };
    let settle: ((ok: boolean) => void) | undefined;
    const onRegenerateTitle = vi.fn((_task: unknown, onSettled: (ok: boolean) => void) => { settle = onSettled; });
    openMenu(renderRow(task, "scout", true, { onRegenerateTitle }));
    const idle = buttonWithLabel(renderRow(task, "scout", false, { onRegenerateTitle }), "Regenerate title")!;
    (idle.props!.onClick as () => void)();
    expect(onRegenerateTitle).toHaveBeenCalledTimes(1);

    const pending = buttonWithLabel(renderRow(task, "scout", false, { onRegenerateTitle }), "Regenerating…")!;
    expect(pending.props!.disabled).toBe(true);
    expect(pending.props!["aria-busy"]).toBe(true);
    (pending.props!.onClick as () => void)();
    expect(onRegenerateTitle).toHaveBeenCalledTimes(1);

    settle!(false);
    const again = buttonWithLabel(renderRow(task, "scout", false, { onRegenerateTitle }), "Regenerate title")!;
    expect(again.props!.disabled).toBe(false);
    vi.unstubAllGlobals();
  });
});

describe("Thread link", () => {
  it("shows the assigned link as a chip and removes it from the menu", () => {
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("document", { body: { nodeType: 1 } });
    const task = { threadId: "t1", title: "Fix the login", link: "https://github.com/o/r/pull/42" };
    const onLink = vi.fn();
    const closed = renderRow(task, "scout", true, { onLink });
    let chip: RowNode | undefined;
    walk(closed, (element) => { if (element.type === "a") chip = element; });
    expect(chip?.props).toMatchObject({ href: task.link, target: "_blank", "aria-label": "Open #42" });
    expect(textOf(chip)).toBe("#42");
    let other: RowNode | undefined;
    walk(renderRow({ ...task, link: "https://docs.example.com/plan" }, "scout", true, { onLink }), (element) => { if (element.type === "a") other = element; });
    expect(textOf(other)).toBe("Link");
    expect(other?.props?.["aria-label"]).toBe("Open https://docs.example.com/plan");
    (moreMenuButton(closed)!.props!.onClick as (event: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 200 }) } });
    (buttonWithLabel(renderRow(task, "scout", false, { onLink }), "Remove link")!.props!.onClick as () => void)();
    expect(onLink).toHaveBeenCalledWith(task, null);
    const unlinked = { threadId: "t2", title: "No link" };
    (moreMenuButton(renderRow(unlinked, "scout", true, { onLink }))!.props!.onClick as (event: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 200 }) } });
    expect(buttonWithLabel(renderRow(unlinked, "scout", false, { onLink }), "Remove link")).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("places the chip before the timestamp, outside the row button", () => {
    const now = Date.UTC(2026, 8, 25, 12, 0, 0);
    const markup = renderToStaticMarkup(createElement(SidebarThreadRow, {
      task: { threadId: "t", title: "Fix", updatedAt: now - 3_600_000, link: "https://github.com/o/r/pull/42" },
      ownerId: "b", current: false, now, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
    }));
    expect(markup.indexOf("</button>")).toBeLessThan(markup.indexOf(">#42</a>"));
    expect(markup.indexOf(">#42</a>")).toBeLessThan(markup.indexOf("<time"));
  });

  // The bot panel's taller rows align to the top; the time column is pushed down to the title line and the chip must be too.
  it("lines the chip up with the title in the bot panel's taller rows", () => {
    const now = Date.UTC(2026, 8, 25, 12, 0, 0);
    const render = (panel: boolean) => renderToStaticMarkup(createElement(SidebarThreadRow, {
      task: { threadId: "t", title: "Fix", updatedAt: now - 3_600_000, link: "https://github.com/o/r/pull/42" },
      ownerId: "b", current: false, now, panel, preview: "Last line", onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
    }));
    const chipClass = (markup: string) => /<a [^>]*class="([^"]*)"[^>]*>#42<\/a>/.exec(markup)?.[1].split(" ") ?? [];
    expect(chipClass(render(true))).toContain("mt-2.5");
    expect(chipClass(render(false))).not.toContain("mt-2.5");
  });

  it("hides the chip in Simple mode, in the sidebar and the bot panel", () => {
    interfaceMode.advanced = false;
    const now = Date.UTC(2026, 8, 25, 12, 0, 0);
    for (const panel of [false, true]) {
      const markup = renderToStaticMarkup(createElement(SidebarThreadRow, {
        task: { threadId: "t", title: "Fix", updatedAt: now - 3_600_000, link: "https://github.com/o/r/pull/42" },
        ownerId: "b", current: false, now, panel, preview: "Last line", onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
      }));
      expect(markup).toContain("Fix");
      expect(markup).not.toContain("#42");
      expect(markup).not.toContain("<a ");
    }
  });
});

describe("helper threads a bot opened", () => {
  const opener = { botId: "pepper", name: "Pepper", at: 1 };
  const thread = (threadId: string, patch: Record<string, unknown> = {}) =>
    ({ threadId, title: threadId, createdAt: 1, updatedAt: 1, ...patch }) as any;

  it("folds idle bot-opened threads into a group and keeps the person's own threads", () => {
    const tasks = [thread("mine"), thread("email", { openedBy: opener }), thread("pricing", { openedBy: opener })];
    const { own, helpers } = partitionHelperThreads(tasks, "mine");
    expect(own.map((task) => task.threadId)).toEqual(["mine"]);
    expect(helpers.map((task) => task.threadId)).toEqual(["email", "pricing"]);
  });

  it("never folds the bot's main thread away, whoever opened it", () => {
    const tasks = [thread("mine"), thread("email", { openedBy: opener }), thread("pricing", { openedBy: opener })];
    const { own, helpers } = partitionHelperThreads(tasks, "mine", "", [], "email");
    expect(own.map((task) => task.threadId)).toEqual(["mine", "email"]);
    expect(helpers.map((task) => task.threadId)).toEqual(["pricing"]);
  });

  it("keeps a helper thread in view while it needs the person or is doing something, as the phone lists it", () => {
    const tasks = [
      thread("open-now", { openedBy: opener }),
      thread("approval", { openedBy: opener, activity: "waiting-on-you" }),
      thread("reply", { openedBy: opener, unread: true }),
      thread("pinned", { openedBy: opener, pinned: true }),
      thread("working", { openedBy: opener, busy: true }),
      thread("thinking", { openedBy: opener, activity: "working" }),
      thread("waiting", { openedBy: opener, waitingForTeammates: true }),
      thread("queued", { openedBy: opener, queued: true }),
    ];
    const { own, helpers } = partitionHelperThreads(tasks, "open-now");
    expect(own.map((task) => task.threadId)).toEqual(["open-now", "approval", "reply", "pinned", "working", "thinking", "waiting", "queued"]);
    expect(helpers).toEqual([]);
  });

  it("keeps a working start_thread helper folded until it is open, asks the person or has an unread reply", () => {
    const helper = { ...opener, helper: true as const };
    const tasks = [
      thread("researching", { openedBy: helper, busy: true }),
      thread("reviewing", { openedBy: helper, activity: "working" }),
      thread("queued", { openedBy: helper, queued: true }),
      thread("open-now", { openedBy: helper, busy: true }),
      thread("approval", { openedBy: helper, activity: "waiting-on-you" }),
      thread("failed", { openedBy: helper, unread: true }),
    ];
    const { own, helpers } = partitionHelperThreads(tasks, "open-now");
    expect(helpers.map((task) => task.threadId)).toEqual(["researching", "reviewing", "queued"]);
    expect(own.map((task) => task.threadId)).toEqual(["open-now", "approval", "failed"]);
  });

  it("leaves filed, closed, archived and snoozed helper threads where they already go", () => {
    const tasks = [
      thread("filed", { openedBy: opener, projectId: "launch" }),
      thread("closed", { openedBy: opener, closedBy: opener }),
      thread("archived", { openedBy: opener, archivedAt: 1 }),
      thread("snoozed", { openedBy: opener, snoozedUntil: Date.now() + 60_000 }),
    ];
    const { helpers } = partitionHelperThreads(tasks, "mine", "", [{ id: "launch", name: "Launch" } as any]);
    expect(helpers).toEqual([]);
  });

  it("does not group search results", () => {
    const tasks = [thread("email", { openedBy: opener })];
    expect(partitionHelperThreads(tasks, "mine", "email")).toEqual({ own: tasks, helpers: [] });
  });
});

describe("the thread menu", () => {
  const openMenu = (tree: RowNode) => {
    (moreMenuButton(tree)!.props!.onClick as (event: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 200 }) } });
  };
  const every = {
    onRegenerateTitle: vi.fn(), onMove: vi.fn(), onArchive: vi.fn(), onPin: vi.fn(), onSnooze: vi.fn(), onLink: vi.fn(),
    onRefreshPermissions: vi.fn(), onMemory: vi.fn(), folders: [{ id: "f", name: "Folder" }],
  } as Partial<ThreadRowProps>;
  const labels = (tree: RowNode) => {
    const found: string[] = [];
    walk(tree, (element) => { if (element.type === "button" && element.props?.type === "button") found.push(textOf(element)); });
    return found;
  };

  it("keeps Rename, Memory, Pin, Archive and Delete in Simple mode", () => {
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("document", { body: { nodeType: 1 } });
    interfaceMode.advanced = false;
    const task = { threadId: "t1", title: "Acme NDA", link: "https://example.com/pr/1" };
    openMenu(renderRow(task, "scout", true, every));
    const menu = labels(renderRow(task, "scout", false, every)).filter((label) => label !== "" && label !== task.title);
    expect(menu).toEqual(["Rename thread", "Memory", "Pin", "Archive", "Delete thread"]);
    vi.unstubAllGlobals();
  });

  it("adds Memory to Advanced mode's full menu", () => {
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("document", { body: { nodeType: 1 } });
    const task = { threadId: "t1", title: "Acme NDA", link: "https://example.com/pr/1" };
    openMenu(renderRow(task, "scout", true, every));
    const menu = renderRow(task, "scout", false, every);
    for (const label of ["Copy link", "Rename", "Memory", "Regenerate title", "Pin", "Remove link", "Archive", "Refresh permissions", "Delete"]) {
      expect(buttonWithLabel(menu, label), label).toBeDefined();
    }
    vi.unstubAllGlobals();
  });

  it("opens the conversation, then its memory", () => {
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("document", { body: { nodeType: 1 } });
    interfaceMode.advanced = false;
    const order: string[] = [];
    const extra = { onSelect: vi.fn(() => order.push("select")), onMemory: vi.fn(() => order.push("memory")) } as Partial<ThreadRowProps>;
    const task = { threadId: "t2", title: "Supermouse lease" };
    openMenu(renderRow(task, "scout", true, extra));
    (buttonWithLabel(renderRow(task, "scout", false, extra), "Memory")!.props!.onClick as () => void)();
    expect(order).toEqual(["select", "memory"]);
    expect(extra.onMemory).toHaveBeenCalledWith(task);
    vi.unstubAllGlobals();
  });
});

describe("Open beside chat", () => {
  const task = { threadId: "t2", title: "Fix the login" };
  const besideButton = (tree: RowNode) => {
    let found: RowNode | undefined;
    walk(tree, (element) => { if (element.props && "data-thread-open-beside" in element.props) found = element; });
    return found;
  };

  it("opens the conversation from the row's own button without selecting it", () => {
    const onOpenBeside = vi.fn(), onSelect = vi.fn();
    const button = besideButton(renderRow(task, "scout", true, { onOpenBeside, onSelect }));
    expect(button?.props?.["aria-label"]).toBe("Open Fix the login beside the chat");
    (button!.props!.onClick as () => void)();
    expect(onOpenBeside).toHaveBeenCalledWith(task);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("has no button where the row can't open beside the chat, or while rows are being ticked", () => {
    expect(besideButton(renderRow(task, "scout"))).toBeUndefined();
    expect(besideButton(renderRow(task, "scout", true, { onOpenBeside: vi.fn(), selectMode: true }))).toBeUndefined();
  });

  it("is in the row's menu in Simple mode too", () => {
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("document", { body: { nodeType: 1 } });
    interfaceMode.advanced = false;
    const onOpenBeside = vi.fn();
    const more = moreMenuButton(renderRow(task, "scout", true, { onOpenBeside }));
    (more!.props!.onClick as (event: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 200 }) } });
    const item = buttonWithLabel(renderRow(task, "scout", false, { onOpenBeside }), "Open beside chat");
    (item!.props!.onClick as () => void)();
    expect(onOpenBeside).toHaveBeenCalledWith(task);
    vi.unstubAllGlobals();
  });

  it("is not mounted in the menu below 768px", () => {
    vi.stubGlobal("window", { innerWidth: 390, innerHeight: 844, matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }) });
    vi.stubGlobal("document", { body: { nodeType: 1 } });
    const onOpenBeside = vi.fn();
    const more = moreMenuButton(renderRow(task, "scout", true, { onOpenBeside }));
    (more!.props!.onClick as (event: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 200 }) } });
    expect(buttonWithLabel(renderRow(task, "scout", false, { onOpenBeside }), "Open beside chat")).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("loads the bot's existing conversation in the side panel", () => {
    const dispatch = vi.fn();
    threadRowActions("scout", dispatch).onOpenBeside(task);
    expect(dispatch).toHaveBeenCalledWith({ type: "openForkPanel", kind: "bot", ownerId: "scout", threadId: "t2", focusComposer: true, beside: true });
  });
});
