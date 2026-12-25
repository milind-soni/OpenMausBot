import { describe, expect, it } from "vitest";
import { parseThreadCursor, SETTLED_AFTER_MS } from "../shared/wire.ts";
import { guardsWith, listPagedThreads, MAX_THREAD_PAGE_LIMIT, pageBotTasks, unreadThreadTotals, withoutFinishedRuns, type PageableTask, type ThreadPageOptions } from "./thread-paging.ts";

const NOW = 1_750_000_000_000;
const OLD = NOW - SETTLED_AFTER_MS - 10_000;
const t = (threadId: string, extra: Partial<PageableTask> = {}): PageableTask => ({ threadId, title: threadId, createdAt: OLD, ...extra });
const ids = (tasks: readonly PageableTask[]) => tasks.map((task) => task.threadId);

/** Every page of a list, in order; `between` runs after each page that has a next one. */
function walk(tasks: () => PageableTask[], options: ThreadPageOptions, between?: (page: number) => void): string[] {
  const seen: string[] = [];
  let before: ThreadPageOptions["before"] = null;
  for (let page = 0; page < 1000; page++) {
    const result = listPagedThreads(tasks(), { ...options, before, now: NOW });
    seen.push(...ids(result.threads));
    if (!result.hasMore) return seen;
    before = parseThreadCursor(result.nextBefore!);
    expect(before, result.nextBefore!).not.toBeNull();
    between?.(page);
  }
  throw new Error("the walk did not end");
}

describe("pages with pinned conversations", () => {
  it("an old pinned archived conversation is on the first page once, not on every page", () => {
    const tasks = [...Array.from({ length: 6 }, (_, i) => t(`a${i}`, { archivedAt: NOW, createdAt: OLD - i * 1000 })), t("a-pin-old", { pinned: true, archivedAt: NOW, createdAt: OLD - 900_000 })];
    expect(walk(() => tasks, { state: "archived", limit: 2 })).toEqual(["a-pin-old", "a0", "a1", "a2", "a3", "a4", "a5"]);
  });

  it("a page that ends on an old pinned conversation is followed by the newer unpinned ones", () => {
    const tasks = [t("p1", { pinned: true, createdAt: NOW - 5000 }), t("p2", { pinned: true, createdAt: NOW - 900_000 }), t("o1", { createdAt: NOW - 1000 }), t("o2", { createdAt: NOW - 2000 }), t("o3", { createdAt: NOW - 3000 })];
    expect(walk(() => tasks, { state: "open", limit: 2 })).toEqual(["p1", "p2", "o1", "o2", "o3"]);
    expect(walk(() => tasks, { query: "p", limit: 1 })).toEqual(["p1", "p2"]);
    expect(walk(() => tasks, { query: "o", limit: 2 })).toEqual(["o1", "o2", "o3"]);
  });

  it("a pinned conversation a bot closed is open, and never in the settled list", () => {
    const tasks = [t("pin-closed", { pinned: true, closedBy: { kind: "bot" }, createdAt: OLD - 900_000 }), ...Array.from({ length: 6 }, (_, i) => t(`s${i}`, { createdAt: OLD - i * 1000 }))];
    expect(walk(() => tasks, { state: "settled", limit: 2 })).toEqual(["s0", "s1", "s2", "s3", "s4", "s5"]);
    expect(walk(() => tasks, { state: "open", limit: 2 })).toEqual(["pin-closed"]);
    expect(pageBotTasks([t("cp", { pinned: true, closedBy: {}, createdAt: NOW })], { now: NOW }).threadCounts).toEqual({ open: 1, settled: 0, archived: 0, runs: 0, settledMore: 0 });
  });

  it("many pinned among many: every conversation exactly once at every page size", () => {
    const tasks = Array.from({ length: 500 }, (_, i) => t(`t${String(i).padStart(3, "0")}`, { createdAt: OLD - (i % 50) * 1000, ...(i % 23 === 0 ? { pinned: true } : {}), ...(i % 23 === 0 ? {} : { closedBy: {} }) }));
    for (const state of ["open", "settled"] as const) for (const limit of [1, 7, 50, 200]) {
      const seen = walk(() => tasks, { state, limit });
      expect(new Set(seen).size, `${state} ${limit}`).toBe(seen.length);
      expect(seen.length).toBe(tasks.filter((task) => (task.pinned === true) === (state === "open")).length);
    }
  });
});

describe("pages while the list changes", () => {
  const tied = () => Array.from({ length: 6 }, (_, i) => t(`s${i}`, { createdAt: OLD }));

  it("a conversation made between two pages repeats none, though every time is tied", () => {
    let tasks = tied();
    expect(walk(() => tasks, { state: "settled", limit: 2 }, (page) => { if (page === 0) tasks = [t("new", { createdAt: NOW }), ...tasks]; })).toEqual(["s0", "s1", "s2", "s3", "s4", "s5"]);
  });

  it("a conversation deleted between two pages hides none", () => {
    let tasks = tied();
    expect(walk(() => tasks, { state: "settled", limit: 2 }, (page) => { if (page === 0) tasks = tasks.filter((task) => task.threadId !== "s0"); })).toEqual(["s0", "s1", "s2", "s3", "s4", "s5"]);
  });

  it("records with no time page the same way, and none settles by time", () => {
    let tasks = Array.from({ length: 6 }, (_, i) => t(`s${i}`, { createdAt: undefined }));
    expect(walk(() => tasks, { state: "settled", limit: 2 })).toEqual([]);
    expect(walk(() => tasks, { state: "open", limit: 2 }, (page) => { if (page === 0) tasks = [t("new", { createdAt: NOW }), ...tasks]; })).toEqual(["s0", "s1", "s2", "s3", "s4", "s5"]);
  });

  it("the order does not depend on the order the conversations are held in", () => {
    const tasks = tied();
    expect(walk(() => [...tasks].reverse(), { state: "settled", limit: 4 })).toEqual(walk(() => tasks, { state: "settled", limit: 4 }));
  });
});

describe("the first page", () => {
  const filler = Array.from({ length: 30 }, (_, i) => t(`s${i}`, { createdAt: OLD - i * 1000 }));
  const old = OLD - 10_000_000;

  it("carries what must not fall behind the newest 25 settled, however old", () => {
    const tasks = [
      t("active", { createdAt: NOW }), ...filler,
      t("busy-old", { createdAt: old, busy: true }), t("waiting-old", { createdAt: old, waitingForTeammates: true }), t("card-old", { createdAt: old, activity: "waiting-on-you" }),
      t("unread-old", { createdAt: old, unread: true }), t("main-old", { createdAt: old }), t("selected-old", { createdAt: old }), t("pinned-old", { createdAt: old, pinned: true }),
      t("claimed-old", { createdAt: old }), t("approval-old", { createdAt: old }), t("armed-old", { createdAt: old }), t("plain-old", { createdAt: old }),
    ];
    const guards = { running: new Set(["claimed-old"]), waiting: new Set(["approval-old"]), armed: new Set(["armed-old"]) };
    const paged = pageBotTasks(tasks, { keep: ["selected-old", "main-old", undefined], now: NOW, guards });
    const sent = new Set(ids(paged.tasks));
    for (const id of ["active", "busy-old", "waiting-old", "card-old", "unread-old", "main-old", "selected-old", "pinned-old", "claimed-old", "approval-old", "armed-old"]) expect(sent.has(id), id).toBe(true);
    expect(sent.has("plain-old")).toBe(false);
    for (let i = 0; i < 25; i++) expect(sent.has(`s${i}`), `s${i}`).toBe(true);
    for (let i = 25; i < 30; i++) expect(sent.has(`s${i}`), `s${i}`).toBe(false);
    // Running, waiting, armed and pinned ones are open; the unread, main and selected ones are settled but sent.
    expect(paged.threadCounts).toEqual({ open: 8, settled: 34, archived: 0, runs: 0, settledMore: 6 });
    expect(paged.threadCounts.settled - paged.threadCounts.settledMore).toBe(paged.tasks.length - paged.threadCounts.open);
    expect(unreadThreadTotals(tasks)).toEqual({ total: 1, threadIds: ["unread-old"] });
  });

  it("a guard keeps an idle conversation open; a closed one stays settled but is still sent while it runs or is unread", () => {
    const tasks = [...filler, t("closed-running", { createdAt: old, closedBy: {}, busy: true }), t("closed-unread", { createdAt: old, closedBy: {}, unread: true }), t("closed-plain", { createdAt: old, closedBy: {} })];
    const paged = pageBotTasks(tasks, { now: NOW });
    expect(ids(paged.tasks).filter((id) => id.startsWith("closed"))).toEqual(["closed-running", "closed-unread"]);
    expect(paged.threadCounts).toEqual({ open: 0, settled: 33, archived: 0, runs: 0, settledMore: 6 });
    expect(ids(listPagedThreads(tasks, { state: "open", now: NOW }).threads)).toEqual([]);
  });

  it("keeps the order the conversations were given in", () => {
    const tasks = [t("b", { createdAt: NOW - 2 }), t("old", { createdAt: old }), t("a", { createdAt: NOW - 1 }), t("pin", { pinned: true, createdAt: old })];
    expect(ids(pageBotTasks(tasks, { now: NOW }).tasks)).toEqual(["b", "old", "a", "pin"]);
  });

  it("sends an archived conversation only when it is pinned or kept", () => {
    const tasks = [t("arch", { archivedAt: 1 }), t("arch-pin", { archivedAt: 1, pinned: true }), t("arch-selected", { archivedAt: 1 }), t("arch-unread", { archivedAt: 1, unread: true })];
    const paged = pageBotTasks(tasks, { keep: ["arch-selected"], now: NOW });
    expect(ids(paged.tasks)).toEqual(["arch-pin", "arch-selected"]);
    expect(paged.threadCounts).toEqual({ open: 0, settled: 0, archived: 4, runs: 0, settledMore: 0 });
  });
});

describe("an automation's run conversations", () => {
  const tasks = [t("open", { createdAt: NOW }), t("run", { createdAt: NOW, routineRunId: "r1" }), t("run-busy", { createdAt: NOW, routineRunId: "r2", busy: true }),
    t("run-unread", { createdAt: NOW, routineRunId: "r3", unread: true }), t("run-selected", { createdAt: old(), routineRunId: "r4" })];
  function old() { return OLD - 1; }

  it("are in no list, searched or not", () => {
    for (const state of ["open", "settled", "archived"] as const) expect(ids(listPagedThreads(tasks, { state, now: NOW, limit: 200 }).threads).filter((id) => id.startsWith("run"))).toEqual([]);
    expect(ids(listPagedThreads(tasks, { query: "run", now: NOW }).threads)).toEqual([]);
    expect(ids(listPagedThreads(tasks, { query: "run", state: "open", now: NOW }).threads)).toEqual([]);
    expect(listPagedThreads(tasks, { query: "run", now: NOW }).total).toBe(0);
  });

  it("are counted apart, and the first page still carries a running or selected one", () => {
    const paged = pageBotTasks(tasks, { keep: ["run-selected"], now: NOW });
    expect(ids(paged.tasks)).toEqual(["open", "run-busy", "run-selected"]);
    expect(paged.threadCounts).toEqual({ open: 1, settled: 0, archived: 0, runs: 4, settledMore: 0 });
  });

  it("do not count as unread, as the bot's own mark does not count them", () => {
    expect(unreadThreadTotals(tasks)).toEqual({ total: 0, threadIds: [] });
  });
});

describe("search, limits and the total", () => {
  const tasks = [t("Invoices May", { createdAt: NOW }), t("invoices april", { createdAt: OLD }), t("INVOICES 2019", { archivedAt: 1, createdAt: OLD - 5 }), t("Planning", { createdAt: NOW }), t("100% done", { createdAt: NOW }), t("a_b", { createdAt: NOW }), t("axb", { createdAt: NOW })];

  it("matches the title only, ignoring case, in every list at once when no state is given", () => {
    expect(ids(listPagedThreads(tasks, { query: " invoices ", now: NOW }).threads)).toEqual(["Invoices May", "invoices april", "INVOICES 2019"]);
    expect(ids(listPagedThreads(tasks, { query: "invoices", state: "settled", now: NOW }).threads)).toEqual(["invoices april"]);
  });

  it("takes % and _ as themselves", () => {
    expect(ids(listPagedThreads(tasks, { query: "%", now: NOW }).threads)).toEqual(["100% done"]);
    expect(ids(listPagedThreads(tasks, { query: "a_b", now: NOW }).threads)).toEqual(["a_b"]);
  });

  it("with neither state nor search it is the settled list", () => {
    expect(ids(listPagedThreads(tasks, { now: NOW }).threads)).toEqual(["invoices april"]);
  });

  it("total counts the whole list, whatever the cursor and the page size", () => {
    const many = Array.from({ length: 30 }, (_, i) => t(`s${String(i).padStart(2, "0")}`, { createdAt: OLD - i }));
    const first = listPagedThreads(many, { limit: 10, now: NOW });
    const second = listPagedThreads(many, { limit: 10, now: NOW, before: parseThreadCursor(first.nextBefore!) });
    expect([first.total, second.total, first.threads.length, second.threads.length]).toEqual([30, 30, 10, 10]);
    expect(second.threads[0]!.threadId).toBe("s10");
  });

  it("caps a page at the most allowed and floors it at one", () => {
    const many = Array.from({ length: MAX_THREAD_PAGE_LIMIT + 5 }, (_, i) => t(`s${i}`, { createdAt: OLD - i }));
    expect(listPagedThreads(many, { limit: 1e9, now: NOW }).threads.length).toBe(MAX_THREAD_PAGE_LIMIT);
    expect(listPagedThreads(many, { limit: 0, now: NOW }).threads.length).toBe(1);
    const last = listPagedThreads(many.slice(0, 3), { limit: 3, now: NOW });
    expect([last.hasMore, last.nextBefore]).toEqual([false, null]);
  });
});

describe("guards", () => {
  it("joins what a caller knows with what each conversation says of itself", () => {
    const guards = guardsWith([t("busy", { busy: true }), t("team", { waitingForTeammates: true }), t("card", { activity: "waiting-on-you" }), t("idle", { activity: "idle" })], { running: new Set(["claimed"]), armed: new Set(["armed"]) });
    expect(["busy", "claimed", "idle"].map((id) => guards.running!.has(id))).toEqual([true, true, false]);
    expect(["team", "card", "idle"].map((id) => guards.waiting!.has(id))).toEqual([true, true, false]);
    expect(guards.armed!.has("armed")).toBe(true);
  });
});

describe("a list without finished automation runs", () => {
  const run = (threadId: string, extra: Partial<PageableTask> = {}) => t(threadId, { routineRunId: `r-${threadId}`, ...extra });

  it("leaves out a finished run and nothing else, in the order given, and counts what is there", () => {
    const tasks = [
      run("done"), t("old"), t("closed", { closedBy: {} }), t("archived", { archivedAt: NOW }), run("busy", { busy: true }), run("asks", { activity: "waiting-on-you" }),
      run("parked", { activity: "parked.computer" }), run("idle", { activity: "idle" }), run("failed", { activity: "dead" }),
      run("team", { waitingForTeammates: true }), run("marked", { unread: true, heldUnread: "" }), run("never-opened", { unread: true }), run("pinned", { pinned: true }),
      run("armed"), run("claimed"), run("answer"), run("selected"), run("main"), run("done-archived", { archivedAt: NOW }), t("fresh", { createdAt: NOW }),
    ];
    const cut = withoutFinishedRuns(tasks, { now: NOW, keep: ["selected", "main", undefined], guards: { armed: new Set(["armed"]), running: new Set(["claimed"]), waiting: new Set(["answer"]) } })!;
    expect(ids(tasks).filter((id) => !ids(cut.tasks).includes(id))).toEqual(["done", "idle", "failed", "never-opened", "done-archived"]);
    expect(ids(cut.tasks)).toEqual(ids(tasks).filter((id) => ids(cut.tasks).includes(id)));
    for (const task of cut.tasks) expect(tasks).toContain(task);
    expect(cut.threadCounts).toEqual({ open: 1, settled: 2, archived: 1, runs: 16, settledMore: 0 });
  });

  it("says nothing of a list it leaves whole", () => {
    expect(withoutFinishedRuns([t("old"), run("busy", { busy: true })], { now: NOW })).toBeNull();
    expect(withoutFinishedRuns([], { now: NOW })).toBeNull();
  });
});
