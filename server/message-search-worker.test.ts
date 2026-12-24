import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb, closeMessageSearch, deleteThread, insertMessage, searchMessages, searchMessagesAsync } from "./message-db.ts";
import { MessageSearchWorker, SEARCH_WORKER_IDLE_MS } from "./message-search-worker.ts";

beforeEach(async () => {
  await closeMessageSearch();
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  insertMessage("a", { id: "m1", at: 1, role: "user", kind: "text", text: "Literal 10%_\\ path. Hello 世界. " + "long ".repeat(100) + "needle" });
  insertMessage("b", { id: "m2", at: 2, role: "bot", kind: "activity", tool: { name: "Run HELLO migration", ok: true } });
});
afterEach(async () => { await closeMessageSearch(); closeMessageDb(); });

it("preserves literal search, tool names, snippets, order, limits and thread scope", async () => {
  for (const query of ["hello", "10%_\\", "世界", "needle", "absent", "  "]) {
    for (const thread of [undefined, "a", "b", "missing"]) {
      expect(await searchMessagesAsync(query, 1, thread)).toEqual(searchMessages(query, 1, thread));
    }
  }
});

it("sees committed writes and deletions without restarting the worker", async () => {
  expect(await searchMessagesAsync("newly committed")).toEqual([]);
  insertMessage("a", { id: "new", at: 3, role: "user", kind: "text", text: "newly committed" });
  expect(await searchMessagesAsync("newly committed")).toMatchObject([{ threadId: "a", messageId: "new" }]);
  deleteThread("a");
  expect(await searchMessagesAsync("newly committed")).toEqual([]);
});

it("bounds outstanding scans and releases capacity after completion", async () => {
  const pending = Array.from({ length: 8 }, () => searchMessagesAsync("hello"));
  await expect(searchMessagesAsync("hello")).rejects.toMatchObject({ status: 503 });
  expect((await Promise.all(pending)).every(hits => hits.length === 2)).toBe(true);
  expect(await searchMessagesAsync("hello")).toHaveLength(2);
});

it("interrupts pending scans before maintenance and reopens against the new data", async () => {
  const pending = expect(searchMessagesAsync("hello")).rejects.toMatchObject({ status: 503 });
  await closeMessageSearch();
  await pending;
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  insertMessage("replacement", { id: "m", at: 1, role: "user", kind: "text", text: "hello replacement" });
  expect(await searchMessagesAsync("hello")).toMatchObject([{ threadId: "replacement" }]);
});

it("opens read-only, fails safely, and never creates a missing database", async () => {
  const file = join(DATA_DIR, "missing.sqlite"), worker = new MessageSearchWorker(file);
  try {
    await expect(worker.search("private-query", 40)).rejects.toMatchObject({ message: "Search could not finish. Try again shortly.", status: 503 });
    expect(existsSync(file)).toBe(false);
  } finally { await worker.close(); }
});

it("bounds a stuck worker's lifetime and rejects all waiting requests", async () => {
  // A fresh worker cannot import/open SQLite before this short deadline.
  const worker = new MessageSearchWorker(join(DATA_DIR, "messages.db"), 1);
  try {
    const results = await Promise.allSettled([worker.search("hello", 40), worker.search("hello", 40)]);
    expect(results.every(result => result.status === "rejected" && result.reason.status === 503)).toBe(true);
  } finally { await worker.close(); }
});

it("releases an idle worker and starts a fresh one with current search results", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const posted = vi.spyOn(Worker.prototype, "postMessage");
  const worker = new MessageSearchWorker(join(DATA_DIR, "messages.db"));
  try {
    const before = await worker.search("hello", 40);
    const first = posted.mock.contexts[0] as Worker;
    const exited = once(first, "exit");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(SEARCH_WORKER_IDLE_MS);
    await exited;
    expect(first.threadId).toBe(-1);
    expect(vi.getTimerCount()).toBe(0);
    insertMessage("a", { id: "after-idle", at: 3, role: "user", kind: "text", text: "hello after idle" });
    const after = await worker.search("hello", 40);
    expect(after).toEqual(searchMessages("hello"));
    expect(after).toHaveLength(before.length + 1);
    expect(posted.mock.contexts.at(-1)).not.toBe(first);
  } finally {
    await worker.close();
    posted.mockRestore();
    vi.useRealTimers();
  }
});

it("cancels idle shutdown while a new burst is pending and rearms after the last reply", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const terminate = vi.spyOn(Worker.prototype, "terminate");
  const worker = new MessageSearchWorker(join(DATA_DIR, "messages.db"), 30_000, 1_000);
  try {
    await worker.search("hello", 40);
    vi.advanceTimersByTime(999);
    const burst = Array.from({ length: 8 }, () => worker.search("hello", 40));
    vi.advanceTimersByTime(1_001);
    expect(terminate).not.toHaveBeenCalled();
    await expect(worker.search("hello", 40)).rejects.toMatchObject({ status: 503 });
    expect((await Promise.all(burst)).every((hits) => hits.length === 2)).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(999);
    expect(terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await worker.close();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await worker.close();
    terminate.mockRestore();
    vi.useRealTimers();
  }
});

it("does not let a retiring worker or its idle timer interrupt a replacement", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const worker = new MessageSearchWorker(join(DATA_DIR, "messages.db"), 30_000, 1_000);
  try {
    await worker.search("hello", 40);
    vi.advanceTimersByTime(1_000);
    expect(await worker.search("hello", 40)).toEqual(searchMessages("hello"));
    await worker.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(await worker.search("hello", 40)).toHaveLength(2);
  } finally {
    await worker.close();
    vi.useRealTimers();
  }
});

it("does not keep an otherwise finished process alive for either idle timer", () => {
  const source = `
    import { MessageSearchWorker } from ${JSON.stringify(new URL("./message-search-worker.ts", import.meta.url).href)};
    import { compareInWorker } from ${JSON.stringify(new URL("./text-changes-worker.ts", import.meta.url).href)};
    const search = new MessageSearchWorker(${JSON.stringify(join(DATA_DIR, "messages.db"))});
    const hits = await search.search("hello", 40);
    const compared = await compareInWorker("The item is old.", "The item is new.");
    console.log(JSON.stringify({ hits: hits.length, compared: "list" in compared }));
  `;
  const output = execFileSync(process.execPath, ["--input-type=module", "--eval", source], { encoding: "utf8", timeout: 10_000 });
  expect(JSON.parse(output)).toEqual({ hits: 2, compared: true });
});
