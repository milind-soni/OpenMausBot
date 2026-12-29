import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BranchEnd } from "./branch-end.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import type { HeldTail } from "./host/snapshot-tail.ts";
import { closeMessageDb } from "./message-db.ts";
import { Store } from "./store.ts";
import { approxBytes, ThreadCache, threadCacheMaxBytes, THREAD_IDLE_MS } from "./thread-cache.ts";
import type { Message } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

describe("Store message cache", () => {
  let now: number;

  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    now = Date.UTC(2026, 9, 1, 9);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  const later = (ms: number) => {
    now += ms;
    vi.setSystemTime(now);
  };

  it("lets an idle conversation go and reloads it unchanged", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Idle" });
    const other = store.createTask(bot.id, "Other", false)!;
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "first" });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "reply" });
    store.patchMessage(bot.threadId, reply.id, { text: "edited reply" });
    store.branchMessage(bot.threadId, first.id, "second try");
    for (let i = 0; i < 5; i++) store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: `frame-${i}`, mime: "image/png" });
    const before = store.messagesFor(bot.threadId);
    const snapshot = structuredClone({ messages: before, leaf: store.activeLeaf(bot.threadId), path: store.activePath(bot.threadId) });

    later(THREAD_IDLE_MS + 1);
    store.messagesFor(other.threadId);

    const after = store.messagesFor(bot.threadId);
    expect(after).not.toBe(before);
    expect({ messages: after, leaf: store.activeLeaf(bot.threadId), path: store.activePath(bot.threadId) }).toEqual(snapshot);
  });

  it("returns independent paths and follows earlier leaves after a reply changes parent", () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const first = store.appendMessage(threadId, { role: "user", kind: "text", text: "first" });
    const reply = store.appendMessage(threadId, { role: "bot", kind: "text", text: "reply", turnId: "old" });
    const last = store.appendMessage(threadId, { role: "bot", kind: "text", text: "last", turnId: "new" });
    const path = store.activePath(threadId);
    expect(path.pop()).toBe(last);
    expect(store.activePath(threadId)).toEqual([first, reply, last]);
    expect(store.activePath(threadId, reply.id)).toEqual([first, reply]);
    expect(store.activePath(threadId, "missing")).toEqual([]);

    const moved = store.patchMessage(threadId, last.id, { parentId: first.id })!;
    expect(store.activePath(threadId)).toEqual([first, moved]);
    expect(store.markTerminalAssistantMessage(threadId, "old")).toBeNull();
    expect(store.markTerminalAssistantMessage(threadId, "new")?.id).toBe(last.id);
    expect(store.activePath(threadId, reply.id)).toEqual([first, reply]);
  });

  it("respects a stored earlier leaf, a new sibling and a parent inserted after its children", () => {
    const store = new Store(selection);
    const { id, threadId } = store.createBot({}, { seedMessages: false });
    const first = store.appendMessage(threadId, { role: "user", kind: "text", text: "first" });
    const reply = store.appendMessage(threadId, { role: "bot", kind: "text", text: "reply", turnId: "old" });
    const other = store.createTask(id, "Other", false)!;
    store.importTranscript(other.threadId, [first, reply], first.id);
    expect(store.activePath(other.threadId)).toEqual([first]);
    expect(store.markTerminalAssistantMessage(other.threadId, "old")).toBeNull();
    const sibling = store.appendMessage(other.threadId, { role: "bot", kind: "text", text: "retry" });
    expect(store.activePath(other.threadId)).toEqual([first, sibling]);
    const inserted = store.insertMessageAfter(other.threadId, first.id, { role: "bot", kind: "text", text: "note" });
    const ids = (leaf?: string) => store.activePath(other.threadId, leaf).map((m) => m.id);
    expect(ids()).toEqual([first.id, inserted.id, sibling.id]);
    expect(ids(reply.id)).toEqual([first.id, inserted.id, reply.id]);
  });

  it("keeps a conversation someone used within the idle window", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Recent" });
    const other = store.createTask(bot.id, "Other", false)!;
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hello" });
    const before = store.messagesFor(bot.threadId);

    later(THREAD_IDLE_MS / 2);
    store.messagesFor(bot.threadId);
    later(THREAD_IDLE_MS / 2 + 1);
    store.messagesFor(other.threadId);

    expect(store.messagesFor(bot.threadId)).toBe(before);
  });

  it("keeps a conversation whose turn is still running, however long it is quiet", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Busy" });
    const other = store.createTask(bot.id, "Other", false)!;
    const room = store.createGroup("Room", [bot.id]);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "long job" });
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "room job" });
    store.setTaskActivity(bot.id, bot.threadId, "working");
    store.patchGroup(room.id, { busyBotId: bot.id });
    const direct = store.messagesFor(bot.threadId);
    const roomLines = store.messagesFor(room.threadId);

    later(THREAD_IDLE_MS * 3);
    store.messagesFor(other.threadId);

    expect(store.messagesFor(bot.threadId)).toBe(direct);
    expect(store.messagesFor(room.threadId)).toBe(roomLines);
  });

  it("writes that land after a reload are kept", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Writer" });
    const other = store.createTask(bot.id, "Other", false)!;
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "before" });

    later(THREAD_IDLE_MS + 1);
    store.messagesFor(other.threadId);
    const added = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "after" });

    expect(store.messagesFor(bot.threadId).map((message) => message.text)).toEqual(
      new Store(selection).messagesFor(bot.threadId).map((message) => message.text),
    );
    expect(store.activeLeaf(bot.threadId)).toBe(added.id);
  });
});

describe("ThreadCache byte cap", () => {
  const text = (id: string, size: number): Message => ({ id, at: 1, role: "bot", kind: "text", text: "x".repeat(size) }) as Message;
  const rows = (id: string, size: number) => ({ messages: [text(`${id}-1`, size)], activeLeafId: null });
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("gives back the least recently used transcripts past the cap, never a busy one, the one just read, or one read moments ago", () => {
    const busy = new Set<string>();
    const cache = new ThreadCache(() => busy, 30_000);
    for (const id of ["a", "b", "c"]) cache.load(id, rows(id, 9_000));
    vi.setSystemTime(1_000_000 + 10_000);
    busy.add("a");
    cache.get("b");
    cache.load("d", rows("d", 9_000));
    // a is busy, b was just read again, so c (least recently used of the rest) goes.
    expect(["a", "b", "c", "d"].filter((id) => cache.get(id))).toEqual(["a", "b", "d"]);
    expect(cache.approxBytes).toBeLessThanOrEqual(30_000);

    vi.setSystemTime(1_000_000 + 20_000);
    cache.load("huge", rows("huge", 100_000));
    expect(cache.get("huge")).toBeDefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.size).toBe(2);
  });

  it("does not count a look at a transcript as a use of it", () => {
    const cache = new ThreadCache(() => new Set(), 1_000_000);
    cache.load("a", rows("a", 1_000));
    vi.setSystemTime(1_000_000 + THREAD_IDLE_MS - 1);
    expect(cache.peek("a")).toBeDefined();
    vi.setSystemTime(1_000_000 + THREAD_IDLE_MS);
    cache.get("b");
    expect(cache.peek("a")).toBeUndefined();
  });

  it("keeps the end of a branch until its transcript is loaded or deleted, and past their share the ones used last", () => {
    const cache = new ThreadCache(() => new Set(), 16_000);
    const begin = () => new BranchEnd({ leaf: null, row: () => undefined, find: () => undefined, since: () => 0, writtenAfter: () => 0 });
    const isKept = (id: string) => { let begun = false; cache.keptEnd(id, () => { begun = true; return begin(); }); return !begun; };
    expect([isKept("a"), isKept("a")]).toEqual([false, true]);
    cache.load("a", rows("a", 10));
    expect([isKept("a"), isKept("a")]).toEqual([false, true]);
    cache.delete("a");
    expect(isKept("a")).toBe(false);

    const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
    ids.forEach(isKept);
    isKept("b");
    vi.setSystemTime(1_000_000 + 60_000);
    cache.get("none");
    expect(ids.filter(isKept)).toEqual(["b", "e", "f", "g", "h"]);
  });

  it("keeps the rows a list shows of a conversation until its transcript is loaded or deleted, and none of a loaded one", () => {
    const cache = new ThreadCache(() => new Set(), 80_000);
    const tail = (bytes: number) => ({ bytes }) as HeldTail;
    const keep = (id: string, bytes = 8_000) => { cache.keepTail(id, tail(bytes)); return cache.keptTail(id) !== undefined; };
    expect(keep("a")).toBe(true);
    cache.load("a", rows("a", 10));
    expect([cache.keptTail("a"), keep("a")]).toEqual([undefined, false]);
    cache.delete("a");
    expect(keep("a")).toBe(true);
    cache.delete("a");
    expect(cache.keptTail("a")).toBeUndefined();

    expect([keep("a"), keep("b"), keep("c"), keep("b")], "within their share, and those in use stay").toEqual([true, true, false, true]);
    vi.setSystemTime(1_000_000 + THREAD_IDLE_MS);
    cache.keptTail("a");
    expect([keep("c"), cache.keptTail("a") !== undefined, cache.keptTail("b") !== undefined]).toEqual([true, true, false]);
  });

  it("counts what a transcript gains and loses, and what a delete gives back", () => {
    const cache = new ThreadCache(() => new Set(), 1_000_000);
    cache.load("a", rows("a", 1_000));
    const before = cache.approxBytes;
    const added = text("a-2", 5_000);
    cache.grew("a", added);
    expect(cache.approxBytes).toBe(before + approxBytes(added));
    cache.grew("a", text("a-2", 2_000), added);
    expect(cache.approxBytes).toBe(before + approxBytes(text("a-2", 2_000)));
    cache.grew("nobody", added);
    cache.delete("a");
    expect(cache.approxBytes).toBe(0);
  });
});

describe("the transcript cache's count of a thread with live screens", () => {
  beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true }); });
  afterEach(() => { closeMessageDb(); });

  it("gives back what pruned screen frames held, so many frames do not fill the cap", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const cache = (store as unknown as { threads: ThreadCache }).threads;
    const frame = "x".repeat(200_000);
    for (let i = 0; i < 50; i++) store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: frame } as never);
    const kept = store.messagesFor(bot.threadId).filter((message) => message.kind === "screen" && message.png).length;
    expect(kept).toBe(4);
    expect(cache.approxBytes).toBeLessThan(5 * 200_000 + 100_000);
  });
});

describe("the transcript cache's size and its idle sweep", () => {
  afterEach(() => vi.useRealTimers());

  it("holds 48 MB of transcripts on a small box and 256 MB above it, unless OMB_THREAD_CACHE_MB says otherwise", () => {
    expect(threadCacheMaxBytes({}, true)).toBe(48 * 1024 * 1024);
    expect(threadCacheMaxBytes({}, false)).toBe(256 * 1024 * 1024);
    expect(threadCacheMaxBytes({ OMB_THREAD_CACHE_MB: "96" }, true)).toBe(96 * 1024 * 1024);
    expect(threadCacheMaxBytes({ OMB_THREAD_CACHE_MB: "512" }, false)).toBe(512 * 1024 * 1024);
    for (const unusable of ["0", "-4", "many", ""]) expect(threadCacheMaxBytes({ OMB_THREAD_CACHE_MB: unusable }, true)).toBe(48 * 1024 * 1024);
  });

  it("keeps a quarter of the cap for other transcripts while one huge busy conversation fills it alone", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const rows = (id: string, size: number) => ({ messages: [{ id: `${id}-1`, at: 1, role: "bot", kind: "text", text: "x".repeat(size) } as Message], activeLeafId: null });
    const busy = new Set(["huge"]);
    const cache = new ThreadCache(() => busy, 10_000);
    cache.load("huge", rows("huge", 20_000));
    for (const id of ["a", "b"]) { cache.load(id, rows(id, 1_000)); vi.setSystemTime(Date.now() + 6_000); }
    cache.load("c", rows("c", 1_000));
    expect([cache.get("a"), cache.get("b"), cache.get("c")].every(Boolean)).toBe(true);
    vi.setSystemTime(Date.now() + 6_000);
    cache.load("d", rows("d", 1_000));
    // The others held more than a quarter of the cap: only the least recently used of them went.
    expect(cache.size).toBe(4);
    expect(cache.get("a")).toBeUndefined();
    expect(["huge", "b", "c", "d"].every((id) => cache.get(id) !== undefined)).toBe(true);
  });

  it("gives an idle transcript back on its timer with no read, keeps a busy one, and stops the timer once empty", () => {
    const rows = (id: string, size: number) => ({ messages: [{ id: `${id}-1`, at: 1, role: "bot", kind: "text", text: "x".repeat(size) } as Message], activeLeafId: null });
    vi.useFakeTimers();
    const busy = new Set(["b"]);
    const cache = new ThreadCache(() => busy, 1_000_000);
    cache.load("a", rows("a", 1_000));
    cache.load("b", rows("b", 1_000));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(THREAD_IDLE_MS + 60_000);
    expect(cache.size).toBe(1);
    busy.clear();
    vi.advanceTimersByTime(60_000);
    expect(cache.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
