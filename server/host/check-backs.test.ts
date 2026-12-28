import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CHECK_BACK_LIMITS, type CheckBackLine } from "../../shared/check-back.ts";
import { BUSY_RETRY_MS, CHECK_BACK_FILE, START_RETRY_MS, START_TRIES, checkBackPrompt, createCheckBacks, type CheckBackDeps, type NewCheckBack } from "./check-backs.ts";
import { cancelSteeredMessage, hasQueuedSteeredMessages, onSteeredQueueChange, queueSteeredMessage } from "../steer-queue.ts";

const T0 = Date.UTC(2026, 10, 19, 14, 0);
const MIN = 60_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness(over: Partial<CheckBackDeps> = {}, dir = mkdtempSync(join(tmpdir(), "omb-check-backs-"))) {
  if (!dirs.includes(dir)) dirs.push(dir);
  const h = {
    dir,
    clock: T0,
    alive: new Set(["scout:t1", "scout:t2", "ada:t9"]),
    busy: new Set<string>(),
    lines: new Map<string, CheckBackLine>(),
    started: [] as Array<{ id: string; threadId: string; prompt: string; origin: unknown; ownerLine?: string }>,
    refuseStart: null as string | null,
  };
  let lineId = 0;
  const manager = createCheckBacks({
    dataDir: dir,
    now: () => h.clock,
    alive: (botId, threadId) => h.alive.has(`${botId}:${threadId}`),
    busy: (botId, threadId) => h.busy.has(`${botId}:${threadId}`),
    line: (_record, line, messageId) => { const id = messageId ?? `m${++lineId}`; h.lines.set(id, line); return id; },
    start: async (record, prompt) => {
      if (h.refuseStart) throw new Error(h.refuseStart);
      h.started.push({ id: record.id, threadId: record.threadId, prompt, origin: record.origin, ownerLine: record.ownerLine });
    },
    log: () => {},
    ...over,
  });
  return { h, manager };
}

/** A due check-back as a server finds it on disk after `tries` refused starts, so a test near the limit does not spend them one save at a time. */
function storedWithTries(tries: number, over: Partial<CheckBackDeps> = {}) {
  const first = harness();
  first.manager.create(asked());
  const file = join(first.h.dir, CHECK_BACK_FILE);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  saved.checkBacks[0].tries = tries;
  writeFileSync(file, JSON.stringify(saved));
  const again = harness(over, first.h.dir);
  again.h.clock = T0 + 5 * MIN;
  return again;
}

const asked = (over: Partial<NewCheckBack> = {}): NewCheckBack => ({
  botId: "scout", threadId: "t1", note: "see if CI passed", dueAt: T0 + 5 * MIN, zone: "Europe/Berlin",
  origin: { kind: "user", request: "fix the build and tell me when CI is green", person: "p_aaaaaaaaaaaaaaaaaaaaaa" }, ...over,
});

describe("check-backs", () => {
  it("names the bot's conversations with one pending, and no other bot's", () => {
    const { manager } = harness();
    expect(manager.threads("scout")).toEqual([]);
    manager.create(asked());
    manager.create(asked({ threadId: "t2" }));
    manager.create(asked({ botId: "ada", threadId: "t9" }));
    expect(manager.threads("scout").sort()).toEqual(["t1", "t2"]);
    expect(manager.threads("ada")).toEqual(["t9"]);
    expect(manager.threads("nobody")).toEqual([]);
  });

  it("fires once at its time in the same conversation, with nobody asked, and keeps the asker's origin", async () => {
    const { h, manager } = harness();
    const made = manager.create(asked());
    expect(made.ok).toBe(true);
    const [lineId] = [...h.lines.keys()];
    expect(h.lines.get(lineId!)).toMatchObject({ status: "pending", dueAt: T0 + 5 * MIN, note: "see if CI passed" });
    await manager.tick();
    expect(h.started).toEqual([]);
    h.clock = T0 + 5 * MIN;
    await manager.tick();
    await manager.tick();
    expect(h.started).toHaveLength(1);
    expect(h.started[0]).toMatchObject({ threadId: "t1", origin: { kind: "user", person: "p_aaaaaaaaaaaaaaaaaaaaaa" } });
    expect(h.started[0]!.prompt).toContain("What to check: see if CI passed");
    expect(h.started[0]!.prompt).not.toContain("runs now, once, late");
    expect(h.lines.get(lineId!)).toMatchObject({ status: "started", startedAt: T0 + 5 * MIN });
    expect(manager.list("scout", "t1")).toEqual([]);
  });

  it("never lends a computer on a later turn", () => {
    const { manager } = harness();
    const made = manager.create(asked({ origin: { kind: "user", request: "x", lends: true } }));
    expect(made.ok && made.record.origin).toEqual({ kind: "user", request: "x" });
  });

  it("lends on its later turn only when the harness says the setting turn could, and only for a named person", async () => {
    const { h, manager } = harness();
    const ada = "p_aaaaaaaaaaaaaaaaaaaaaa";
    const made = manager.create(asked({ origin: { kind: "user", request: "x", person: ada }, lends: true }));
    expect(made.ok && made.record.origin).toEqual({ kind: "user", request: "x", person: ada, lends: true });
    expect(harness({}, h.dir).manager.list("scout", "t1")[0]!.origin, "kept on disk").toEqual({ kind: "user", request: "x", person: ada, lends: true });
    h.clock += 5 * MIN;
    await manager.tick();
    expect(h.started[0]!.origin).toEqual({ kind: "user", request: "x", person: ada, lends: true });
    const nobody = harness().manager.create(asked({ origin: { kind: "user", request: "x" }, lends: true }));
    expect(nobody.ok && nobody.record.origin, "for nobody, it lends nothing").toEqual({ kind: "user", request: "x" });
    const outside = harness().manager.create(asked({ origin: { kind: "outside" }, lends: true }));
    expect(outside.ok && outside.record.origin).toEqual({ kind: "outside" });
  });

  it("lends nothing while a guest may sign in: when it is set, and again when it starts", async () => {
    const ada = "p_aaaaaaaaaaaaaaaaaaaaaa";
    let guests = true;
    const { manager } = harness({ guests: () => guests });
    const refused = manager.create(asked({ origin: { kind: "user", request: "x", person: ada }, lends: true }));
    expect(refused.ok && refused.record.origin, "a guest may sign in when it is set").toEqual({ kind: "user", request: "x", person: ada });

    const later = harness({ guests: () => guests });
    guests = false;
    const made = later.manager.create(asked({ threadId: "t2", origin: { kind: "user", request: "y", person: ada }, lends: true }));
    expect(made.ok && made.record.origin).toEqual({ kind: "user", request: "y", person: ada, lends: true });
    guests = true;
    later.h.clock += 5 * MIN;
    await later.manager.tick();
    expect(later.h.started[0]!.origin, "a guest link opened before it starts").toEqual({ kind: "user", request: "y", person: ada });
  });

  it("keeps the owner's line its turn answered, for the wake's card, and only that", async () => {
    const { h, manager } = harness();
    const made = manager.create(asked({ ownerLine: "u1" }));
    expect(made.ok && made.record.ownerLine).toBe("u1");
    expect(manager.create(asked()).ok && manager.list("scout", "t1").map((record) => record.ownerLine)).toEqual(["u1", undefined]);
    h.clock += 5 * MIN;
    await manager.tick();
    expect(h.started[0]).toMatchObject({ ownerLine: "u1" });
  });

  it("carries the condition into the turn", async () => {
    const { h, manager } = harness();
    manager.create(asked({ note: "chase the client", condition: "they have not replied" }));
    h.clock += 5 * MIN;
    await manager.tick();
    expect(h.started[0]!.prompt).toContain("Only if this holds: they have not replied.");
  });

  it("refuses times under a minute or past 90 days, and over the limits", () => {
    const { manager } = harness();
    expect(manager.create(asked({ dueAt: T0 + 30_000 }))).toMatchObject({ ok: false, error: expect.stringContaining("less than a minute") });
    expect(manager.create(asked({ dueAt: T0 + CHECK_BACK_LIMITS.maxMs + MIN }))).toMatchObject({ ok: false, error: expect.stringContaining("90 days") });
    expect(manager.create(asked({ dueAt: T0 + CHECK_BACK_LIMITS.maxMs })).ok).toBe(true);
    for (let i = 1; i < CHECK_BACK_LIMITS.perConversation; i++) expect(manager.create(asked()).ok).toBe(true);
    expect(manager.create(asked())).toMatchObject({ ok: false, error: expect.stringContaining("already has 10") });
    expect(manager.create(asked({ threadId: "t2" })).ok).toBe(true);
  });

  it("holds a bot to its limit across conversations", () => {
    const { h, manager } = harness();
    for (let i = 0; i < CHECK_BACK_LIMITS.perBot; i++) {
      h.alive.add(`scout:c${i}`);
      expect(manager.create(asked({ threadId: `c${i}` })).ok).toBe(true);
    }
    h.alive.add("scout:c-more");
    expect(manager.create(asked({ threadId: "c-more" }))).toMatchObject({ ok: false, error: expect.stringContaining("50") });
    expect(manager.create(asked({ botId: "ada", threadId: "t9" })).ok).toBe(true);
  });

  it("survives a restart and catches up once, late, after the computer slept", async () => {
    const first = harness();
    first.manager.create(asked());
    first.manager.create(asked({ dueAt: T0 + 60 * MIN, note: "second" }));
    expect(JSON.parse(readFileSync(join(first.h.dir, CHECK_BACK_FILE), "utf8")).checkBacks).toHaveLength(2);
    const again = harness({}, first.h.dir);
    again.h.clock = T0 + 3 * 24 * 60 * MIN;
    await again.manager.tick();
    expect(again.h.started.map((one) => one.prompt.includes("runs now, once, late"))).toEqual([true, true]);
    expect(again.h.started).toHaveLength(2);
    expect(JSON.parse(readFileSync(join(first.h.dir, CHECK_BACK_FILE), "utf8")).checkBacks).toEqual([]);
  });

  it("does not start again one that was mid-start when the server stopped", async () => {
    const first = harness();
    first.manager.create(asked());
    const file = join(first.h.dir, CHECK_BACK_FILE);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.checkBacks[0].startingAt = T0 + 5 * MIN;
    writeFileSync(file, JSON.stringify(saved));
    const again = harness({}, first.h.dir);
    again.h.clock = T0 + 10 * MIN;
    again.manager.start();
    again.manager.stop();
    await again.manager.tick();
    expect(again.h.started).toEqual([]);
    expect([...again.h.lines.values()][0]).toMatchObject({ status: "failed" });
  });

  it("cancels: the line says so and nothing runs", async () => {
    const { h, manager } = harness();
    const made = manager.create(asked());
    if (!made.ok) throw new Error(made.error);
    expect(manager.cancel(made.record.id)).not.toBeNull();
    expect([...h.lines.values()][0]).toMatchObject({ status: "cancelled" });
    h.clock += 10 * MIN;
    await manager.tick();
    expect(h.started).toEqual([]);
    expect(manager.cancel(made.record.id)).toBeNull();
  });

  it("drops one whose conversation or bot is gone, or whose person left", async () => {
    const { h, manager } = harness();
    manager.create(asked());
    manager.create(asked({ botId: "ada", threadId: "t9" }));
    h.alive.delete("scout:t1");
    h.alive.delete("ada:t9");
    h.clock += 10 * MIN;
    await manager.tick();
    expect(h.started).toEqual([]);
    expect(JSON.parse(readFileSync(join(h.dir, CHECK_BACK_FILE), "utf8")).checkBacks).toEqual([]);
    expect(manager.nextDueAt()).toBeNull();
  });

  it("waits for a busy conversation, and no longer than the retry for messages that never leave", async () => {
    const { h, manager } = harness({ messagesWait: () => true });
    manager.create(asked());
    h.busy.add("scout:t1");
    h.clock += 5 * MIN;
    await manager.tick();
    expect(h.started).toEqual([]);
    h.busy.clear();
    await manager.tick();
    expect(h.started).toEqual([]);
    h.clock += BUSY_RETRY_MS;
    await manager.tick();
    expect(h.started).toHaveLength(1);
  });

  it("starts as soon as its conversation is free, after the messages that wait there", async () => {
    const waiting = new Set<string>();
    const { h, manager } = harness({ messagesWait: (botId, threadId) => waiting.has(`${botId}:${threadId}`) });
    manager.create(asked());
    h.busy.add("scout:t1");
    h.clock += 5 * MIN;
    const look = async () => { manager.botChanged(); await new Promise((done) => setTimeout(done, 5)); };
    manager.start();
    try {
      await look();
      expect(h.started).toEqual([]);
      waiting.add("scout:t1");
      h.busy.clear();
      await look();
      expect(h.started).toEqual([]);
      waiting.clear();
      manager.botChanged();
      await vi.waitFor(() => expect(h.started).toHaveLength(1));
    } finally {
      manager.stop();
    }
  });

  it("lets messages go first that arrive while an earlier check-back is still starting", async () => {
    const waiting = new Set<string>(), started: string[] = [];
    let release = () => {};
    const { h, manager } = harness({
      messagesWait: (botId, threadId) => waiting.has(`${botId}:${threadId}`),
      start: async (record) => { started.push(record.threadId); if (record.threadId === "t1") await new Promise<void>((done) => { release = done; }); },
    });
    manager.create(asked());
    manager.create(asked({ threadId: "t2" }));
    h.busy.add("scout:t1").add("scout:t2");
    h.clock += 5 * MIN;
    manager.start();
    try {
      h.busy.clear();
      manager.botChanged();
      await vi.waitFor(() => expect(started).toEqual(["t1"]));
      waiting.add("scout:t2");
      release();
      await vi.waitFor(() => expect(manager.isTicking).toBe(false));
      expect(started).toEqual(["t1"]);
      waiting.clear();
      manager.botChanged();
      await vi.waitFor(() => expect(started).toEqual(["t1", "t2"]));
    } finally {
      manager.stop();
    }
  });

  it("starts when the last message that waits in its free conversation is taken back", async () => {
    const { h, manager } = harness({ messagesWait: hasQueuedSteeredMessages, onMessagesWaiting: onSteeredQueueChange });
    manager.create(asked());
    h.busy.add("scout:t1");
    h.clock += 5 * MIN;
    manager.start();
    const queued = queueSteeredMessage("scout", "t1", "one more thing");
    try {
      h.busy.clear();
      manager.botChanged();
      await manager.tick();
      expect(h.started).toEqual([]);
      cancelSteeredMessage("scout", queued.id);
      await vi.waitFor(() => expect(h.started).toHaveLength(1));
    } finally {
      cancelSteeredMessage("scout", queued.id);
      manager.stop();
    }
  });

  it("looks no more for one whose conversation went away while it waited", () => {
    const { h, manager } = harness();
    manager.create(asked());
    h.busy.add("scout:t1");
    h.clock += 5 * MIN;
    manager.start();
    h.alive.clear();
    expect(manager.list("scout", "t1")).toEqual([]);
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      manager.botChanged();
      expect(timers).not.toHaveBeenCalled();
    } finally {
      timers.mockRestore();
      manager.stop();
    }
  });

  it("runs nothing when it is cancelled as its conversation gets free", async () => {
    const { h, manager } = harness();
    const made = manager.create(asked());
    h.busy.add("scout:t1");
    h.clock += 5 * MIN;
    manager.start();
    try {
      h.busy.clear();
      manager.botChanged();
      if (made.ok) manager.cancel(made.record.id);
      await new Promise((done) => setTimeout(done, 20));
      expect(h.started).toEqual([]);
      expect([...h.lines.values()]).toMatchObject([{ status: "cancelled" }]);
    } finally {
      manager.stop();
    }
  });

  it("runs nothing for one that is cancelled while an earlier one is still starting", async () => {
    let started!: () => void;
    const { h, manager } = harness({ start: (record, prompt) => {
      h.started.push({ id: record.id, threadId: record.threadId, prompt, origin: record.origin });
      return new Promise<void>((done) => { started = done; });
    } });
    manager.create(asked());
    const later = manager.create(asked({ threadId: "t2", note: "see if the client replied" }));
    h.clock += 5 * MIN;
    const ticking = manager.tick();
    expect(h.started).toHaveLength(1);
    if (later.ok) manager.cancel(later.record.id);
    started();
    await ticking;
    expect(h.started).toHaveLength(1);
  });

  it("starts one of two that wait in the same conversation, and the other after that one's turn", async () => {
    const { h, manager } = harness({ start: async (record, prompt) => {
      h.started.push({ id: record.id, threadId: record.threadId, prompt, origin: record.origin });
      h.busy.add("scout:t1");
    } });
    manager.create(asked());
    manager.create(asked({ note: "see if the client replied" }));
    h.busy.add("scout:t1");
    h.clock += 5 * MIN;
    manager.start();
    try {
      for (const started of [1, 2]) {
        h.busy.clear();
        manager.botChanged();
        await vi.waitFor(() => expect(h.started).toHaveLength(started));
        manager.botChanged();
        await new Promise((done) => setTimeout(done, 20));
        expect(h.started).toHaveLength(started);
      }
      expect(new Set(h.started.map((one) => one.id)).size).toBe(2);
    } finally {
      manager.stop();
    }
  });

  it("keeps one that waits behind a turn through a restart", async () => {
    const first = harness();
    first.manager.create(asked());
    first.h.busy.add("scout:t1");
    first.h.clock += 5 * MIN;
    first.manager.start();
    first.h.busy.clear();
    first.manager.botChanged();
    first.manager.stop();
    await new Promise((done) => setTimeout(done, 20));
    expect(first.h.started).toEqual([]);
    const again = harness({}, first.h.dir);
    again.h.clock = first.h.clock;
    again.manager.start();
    try {
      await vi.waitFor(() => expect(again.h.started).toHaveLength(1));
    } finally {
      again.manager.stop();
    }
  });

  it("does not try a refused start sooner because a bot changed", async () => {
    const { h, manager } = harness();
    manager.create(asked());
    h.refuseStart = "This bot is paused.";
    h.clock += 5 * MIN;
    manager.start();
    try {
      await vi.waitFor(() => expect(manager.nextDueAt()).toBe(h.clock + START_RETRY_MS));
      h.refuseStart = null;
      manager.botChanged();
      await new Promise((done) => setTimeout(done, 20));
      expect(h.started).toEqual([]);
      expect(manager.nextDueAt()).toBe(h.clock + START_RETRY_MS);
    } finally {
      manager.stop();
    }
  });

  it("tries a refused start again, and gives up with a line after many", async () => {
    const { h, manager } = harness();
    manager.create(asked());
    h.refuseStart = "This bot is paused.";
    h.clock += 5 * MIN;
    await manager.tick();
    expect([...h.lines.values()][0]).toMatchObject({ status: "pending" });
    h.refuseStart = null;
    h.clock += START_RETRY_MS;
    await manager.tick();
    expect(h.started).toHaveLength(1);

    // The count of refusals is stored, so a restart two short of giving up needs two more, not all of them.
    const stored = storedWithTries(START_TRIES - 2);
    stored.h.refuseStart = "This bot is paused.";
    stored.h.clock += START_RETRY_MS;
    await stored.manager.tick();
    expect(stored.manager.nextDueAt()).not.toBeNull();
    expect([...stored.h.lines.values()]).toEqual([]);
    stored.h.clock += START_RETRY_MS;
    await stored.manager.tick();
    expect([...stored.h.lines.values()].at(-1)).toMatchObject({ status: "failed", why: "This bot is paused." });
    expect(stored.manager.nextDueAt()).toBeNull();
  });

  it("waits out a paused bot without using up its tries", async () => {
    let refusal: Error = Object.assign(new Error("Scout is paused."), { code: "bot_paused" });
    // One refusal short of giving up: a pause that counted as a try would end it at the first tick.
    const held = storedWithTries(START_TRIES - 1, { paused: (error) => (error as { code?: string }).code === "bot_paused", start: async () => { throw refusal; } });
    for (let i = 0; i < 5; i++) {
      held.h.clock += START_RETRY_MS;
      await held.manager.tick();
    }
    expect(held.manager.nextDueAt()).not.toBeNull();
    expect([...held.h.lines.values()]).toEqual([]);
    // The count stood one short all along: the next refusal that is no pause is the last.
    refusal = new Error("Under maintenance.");
    held.h.clock += START_RETRY_MS;
    await held.manager.tick();
    expect([...held.h.lines.values()].at(-1)).toMatchObject({ status: "failed", why: "Under maintenance." });
  });

  it("names the soonest one to wake a sleeping Cloud", () => {
    const { manager } = harness();
    expect(manager.nextDueAt()).toBeNull();
    manager.create(asked({ dueAt: T0 + 90 * MIN }));
    manager.create(asked({ dueAt: T0 + 7 * MIN }));
    expect(manager.nextDueAt()).toBe(T0 + 7 * MIN);
  });

  it("writes the prompt in plain words with the zone", () => {
    const prompt = checkBackPrompt({ ...asked(), id: "c1", createdAt: T0, zone: "Europe/Berlin" }, T0 + 5 * MIN);
    expect(prompt).toContain("(Thu 19 Nov 15:05, Europe/Berlin)");
  });
});
