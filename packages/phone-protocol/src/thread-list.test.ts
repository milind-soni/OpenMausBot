import { describe, expect, it } from "vitest";
import {
  afterThreadCursor, formatThreadCursor, inMainList, isThreadSettled, listedThreads, nextOpenThread, orderedThreadList,
  parseThreadCursor, SETTLED_AFTER_MS, sortedForPaging, threadListCursor, threadOrderAt, threadState, type ThreadListCandidate,
} from "./thread-list.ts";
import * as wire from "./wire.ts";

const NOW = 1_750_000_000_000;
const OLD = NOW - SETTLED_AFTER_MS - 1_000;
const RECENT = NOW - 60_000;
const t = (threadId: string, extra: Partial<ThreadListCandidate> = {}): ThreadListCandidate => ({ threadId, createdAt: RECENT, ...extra });
const ids = (tasks: readonly ThreadListCandidate[]) => tasks.map((task) => task.threadId);

describe("conversation states", () => {
  it("names open, settled, archived and deleted", () => {
    expect(threadState(t("a"), NOW)).toBe("open");
    expect(threadState(t("b", { createdAt: OLD }), NOW)).toBe("settled");
    expect(threadState(t("c", { closedAt: RECENT }), NOW)).toBe("settled");
    expect(threadState(t("d", { closedBy: { botId: "b", name: "Nova", at: RECENT } }), NOW)).toBe("settled");
    expect(threadState(t("e", { archivedAt: RECENT }), NOW)).toBe("archived");
    expect(threadState(t("f", { deletedAt: RECENT }), NOW)).toBe("deleted");
    expect(isThreadSettled(t("b", { createdAt: OLD }), NOW)).toBe(true);
  });

  it("settles by the newest activity, not by when the conversation was made", () => {
    expect(threadState(t("a", { createdAt: OLD, lastThreadOrderAt: RECENT }), NOW)).toBe("open");
    expect(threadState(t("b", { createdAt: OLD, lastThreadOrderAt: OLD }), NOW)).toBe("settled");
    expect(threadState(t("c", { createdAt: NOW - SETTLED_AFTER_MS }), NOW)).toBe("open");
  });

  it("keeps an idle conversation open while a guard holds", () => {
    expect(threadState(t("run", { createdAt: OLD }), NOW, { running: new Set(["run"]) })).toBe("open");
    expect(threadState(t("wait", { createdAt: OLD }), NOW, { waiting: new Set(["wait"]) })).toBe("open");
    expect(threadState(t("armed", { createdAt: OLD }), NOW, { armed: new Set(["armed"]) })).toBe("open");
    expect(threadState(t("other", { createdAt: OLD }), NOW, { running: new Set(["run"]) })).toBe("settled");
  });

  it("a guard does not reopen a conversation that was closed", () => {
    expect(threadState(t("a", { closedBy: {} }), NOW, { running: new Set(["a"]) })).toBe("settled");
  });

  it("a pinned conversation is open even when it was closed or is old", () => {
    expect(threadState(t("a", { pinned: true, closedBy: {} }), NOW)).toBe("open");
    expect(threadState(t("b", { pinned: true, closedAt: 1 }), NOW)).toBe("open");
    expect(threadState(t("c", { pinned: true, createdAt: OLD }), NOW)).toBe("open");
    expect(threadState(t("d", { pinned: true, archivedAt: 1 }), NOW)).toBe("archived");
  });

  it("a record with no time at all is never settled by time, and sorts last", () => {
    const blank: ThreadListCandidate = { threadId: "blank" };
    expect(threadOrderAt(blank)).toBe(0);
    expect(threadState(blank, NOW)).toBe("open");
    expect(ids(sortedForPaging([blank, t("new")]))).toEqual(["new", "blank"]);
  });
});

describe("the lists", () => {
  const tasks = [
    t("open"), t("pinned-closed", { pinned: true, closedBy: {} }), t("closed", { closedBy: {} }), t("idle", { createdAt: OLD }),
    t("archived", { archivedAt: 1 }), t("run", { routineRunId: "r1" }), t("run-archived", { routineRunId: "r2", archivedAt: 1 }),
    t("by-bot", { openedBy: { botId: "b" } }), t("snoozed", { snoozedUntil: 0 }), t("deleted", { deletedAt: 1 }),
  ];

  it("puts every conversation in exactly one of open, settled, archived and runs, and a deleted one in none", () => {
    const listed = listedThreads(tasks, NOW);
    const all = [...ids(listed.open), ...ids(listed.settled), ...ids(listed.archived), ...ids(listed.runs)];
    expect(all.sort()).toEqual(tasks.filter((task) => task.deletedAt === undefined).map((task) => task.threadId).sort());
    expect(new Set(all).size).toBe(all.length);
    expect(ids(listed.settled).sort()).toEqual(["closed", "idle"]);
    expect(ids(listed.archived)).toEqual(["archived"]);
    expect(ids(listed.runs).sort()).toEqual(["run", "run-archived"]);
  });

  it("the main list is the open ones today's list shows: not opened by a bot, not snoozed", () => {
    const listed = listedThreads(tasks, NOW);
    expect(ids(listed.main)).toEqual(["pinned-closed", "open"]);
    expect(ids(listed.open).sort()).toEqual(["by-bot", "open", "pinned-closed", "snoozed"]);
    for (const task of listed.main) expect(inMainList(task, NOW)).toBe(true);
  });

  it("an expired snooze is listed again", () => {
    expect(inMainList(t("a", { snoozedUntil: NOW - 1 }), NOW)).toBe(true);
    expect(inMainList(t("b", { snoozedUntil: NOW + 1 }), NOW)).toBe(false);
  });
});

describe("the functions moved from wire.ts", () => {
  it("are the same functions under both names", () => {
    expect(wire.nextOpenThread).toBe(nextOpenThread);
    expect(wire.orderedThreadList).toBe(orderedThreadList);
  });

  it("keeps input order on ties without moving or copying the conversations", () => {
    const first = t("z", { createdAt: OLD, lastThreadOrderAt: RECENT });
    const second = t("a");
    const pinned = t("pin", { pinned: true, createdAt: OLD });
    const tasks = Object.freeze([first, second, pinned]);
    const sorted = orderedThreadList(tasks);
    expect(ids(sorted)).toEqual(["pin", "z", "a"]);
    expect(sorted[1]).toBe(first);
    expect(sorted[2]).toBe(second);
  });

  it("falls back to a hidden thread before an archived one even when the archived one is pinned", () => {
    const archived = t("archived", { archivedAt: NOW, pinned: true });
    const hidden = t("hidden", { snoozedUntil: 0 });
    const shown = t("shown", { createdAt: OLD });
    expect(nextOpenThread([archived, hidden, shown], NOW)).toBe(shown);
    expect(nextOpenThread([archived, hidden], NOW)).toBe(hidden);
    expect(nextOpenThread([archived, t("run", { routineRunId: "r" })], NOW)).toBe(archived);
  });

  it("nextOpenThread picks as before: time does not settle anything for it", () => {
    expect(nextOpenThread([t("closed", { closedBy: {} }), t("idle", { createdAt: OLD }), t("by-bot", { openedBy: {} })], NOW)?.threadId).toBe("idle");
    expect(nextOpenThread([t("closed", { closedBy: {} }), t("run", { routineRunId: "r" })], NOW)?.threadId).toBe("closed");
    expect(nextOpenThread([t("run", { routineRunId: "r" })], NOW)).toBeUndefined();
    expect(nextOpenThread([t("a"), t("pin", { pinned: true, closedBy: {}, createdAt: OLD })], NOW)?.threadId).toBe("pin");
  });

  it("orderedThreadList breaks a tie by the order given", () => {
    expect(ids(orderedThreadList([t("z"), t("a"), t("p", { pinned: true })]))).toEqual(["p", "z", "a"]);
  });
});

describe("the paging cursor", () => {
  it("orders pinned first, then newest, then by thread id, never by position", () => {
    const tasks = [t("b"), t("a"), t("old-pin", { pinned: true, createdAt: OLD }), t("newer", { createdAt: NOW })];
    expect(ids(sortedForPaging(tasks))).toEqual(["old-pin", "newer", "a", "b"]);
    expect(ids(sortedForPaging([...tasks].reverse()))).toEqual(["old-pin", "newer", "a", "b"]);
  });

  it("round-trips, and refuses anything else", () => {
    const cursor = threadListCursor(t("abc-1_2", { pinned: true, lastThreadOrderAt: 123 }));
    expect(formatThreadCursor(cursor)).toBe("1,123,abc-1_2");
    expect(parseThreadCursor(formatThreadCursor(cursor))).toEqual(cursor);
    expect(parseThreadCursor("0,0,blank")).toEqual({ pinned: false, orderAt: 0, threadId: "blank" });
    for (const bad of ["", "abc", "123,4", "2,1,a", "1,-5,a", "1,1e3,a", "1,0x10,a", "1, ,a", "1,1,", "1,1,a,b", "1,1,a b"]) expect(parseThreadCursor(bad), bad).toBeNull();
  });

  it("every cursor it writes it can read, whatever a record holds for a time", () => {
    const odd: unknown[] = [undefined, 0, -5, 1.5, 1e21, Number.NaN, Number.POSITIVE_INFINITY, "yesterday", null];
    const tasks = odd.map((createdAt, index) => ({ threadId: `t${index}`, createdAt }) as ThreadListCandidate);
    for (const task of tasks) {
      const cursor = threadListCursor(task);
      expect(parseThreadCursor(formatThreadCursor(cursor)), String(task.createdAt)).toEqual(cursor);
    }
    expect(tasks.map(threadOrderAt)).toEqual([0, 0, 0, 1.5, 1e21, 0, 0, 0, 0]);
    expect(ids(sortedForPaging(tasks))).toEqual(["t4", "t3", "t0", "t1", "t2", "t5", "t6", "t7", "t8"]);
    for (const task of tasks) expect(threadState(task, NOW)).toBe(task.threadId === "t3" ? "settled" : "open");
  });

  it("walks every conversation once when one is made or removed between pages, ties included", () => {
    let tasks = [t("pin-old", { pinned: true, createdAt: OLD }), ...["s0", "s1", "s2", "s3", "s4", "s5"].map((id) => t(id, { createdAt: OLD }))];
    const walk = (between: (page: number) => void) => {
      const seen: string[] = [];
      let cursor: ReturnType<typeof threadListCursor> | null = null;
      for (let page = 0; page < 20; page++) {
        const sorted = sortedForPaging(tasks);
        const rest: ThreadListCandidate[] = cursor ? afterThreadCursor(sorted, cursor) : sorted;
        const slice = rest.slice(0, 2);
        seen.push(...ids(slice));
        if (rest.length <= 2) break;
        cursor = threadListCursor(slice.at(-1)!);
        between(page);
      }
      return seen;
    };
    expect(walk(() => {})).toEqual(["pin-old", "s0", "s1", "s2", "s3", "s4", "s5"]);
    expect(walk((page) => { if (page === 0) tasks = [t("new", { createdAt: NOW }), ...tasks]; })).toEqual(["pin-old", "s0", "s1", "s2", "s3", "s4", "s5"]);
    tasks = tasks.filter((task) => task.threadId !== "new");
    expect(walk((page) => { if (page === 0) tasks = tasks.filter((task) => task.threadId !== "s0"); })).toEqual(["pin-old", "s0", "s1", "s2", "s3", "s4", "s5"]);
  });
});
