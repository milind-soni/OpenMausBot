import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { importLegacyDelegations, importLegacyHandoffs, type LegacyThreadResolver } from "./import-legacy.ts";
import { checkInvariants } from "./invariants.ts";
import { createStore, type RuntimeStore } from "./store.ts";
import { Runtime } from "./runtime.ts";
import type { Assignment, TurnRunner } from "./types.ts";

const T0 = 1_700_000_000_000;
const legacy = [
  { id: "gen-1", rootId: "gen-1", threadId: "chief-chat", botId: "chief", key: "root", text: "Ship it", createdAt: T0, status: "source",
    result: "", reported: true, executions: 0, approvalGranted: false, kind: "work", origin: { kind: "user", request: "Ship it" }, restarts: 0 },
  { id: "c-run", rootId: "gen-1", parentId: "gen-1", threadId: "builder-work", botId: "builder", key: "builder", text: "Build it", createdAt: T0 + 1,
    status: "running", result: "", reported: false, executions: 1, startedAt: T0 + 2, approvalGranted: true, kind: "work", restarts: 0 },
  { id: "c-done", rootId: "gen-1", parentId: "gen-1", threadId: "tester-work", botId: "tester", key: "tester", text: "Test it", createdAt: T0 + 3,
    status: "completed", result: "All green", reported: true, executions: 1, lastProgressAt: T0 + 9, approvalGranted: false, kind: "work", restarts: 0 },
  { id: "c-queued", rootId: "gen-1", parentId: "gen-1", groupId: "g1", threadId: "room-1", botId: "writer", key: "writer", text: "Write it", createdAt: T0 + 4,
    status: "queued", result: "", reported: false, executions: 0, approvalGranted: false, kind: "work", requestBatchKey: "b1", restarts: 0 },
];

const stores: RuntimeStore[] = [];

afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
});

const idleRunner: TurnRunner = {
  validate: () => undefined, canStart: () => false, run: async () => ({ kind: "completed", text: "" }),
  park: () => {}, report: () => {}, changed: () => {}, names: (a) => ({ requester: "Chief", assignee: a.assignee.botId }),
};

describe("importLegacyHandoffs", () => {
  it("brings a room-handoff tree over once, keeps ids and lineage, and renames the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-import-"));
    const file = join(dir, "room-handoffs.json");
    writeFileSync(file, JSON.stringify(legacy));
    const store = await createStore({ kind: "sqlite", path: ":memory:" });
    stores.push(store);
    expect(await importLegacyHandoffs(store, file, T0 + 100)).toBe(4);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.migrated`)).toBe(true);
    const root = (await store.get("gen-1"))!;
    expect(root).toMatchObject({ status: "running", depth: 0, executions: 1, origin: { kind: "person", quote: "Ship it" },
      requester: { kind: "person", threadId: "chief-chat" }, assignee: { destination: { kind: "standing_thread", threadId: "chief-chat" } } });
    expect(await store.get("c-run")).toMatchObject({ status: "running", depth: 1, parentId: "gen-1", approved: true, brief: "Build it",
      requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat" }, assignee: { destination: { kind: "work_thread" } } });
    expect(await store.get("c-done")).toMatchObject({ status: "completed", outcome: "done", result: "All green" });
    expect((await store.get("c-done"))!.reportedAt).toBeDefined();
    expect(await store.get("c-queued")).toMatchObject({ status: "queued", batchKey: "b1", assignee: { destination: { kind: "room_thread", groupId: "g1" } } });
    expect((await store.events("c-run")).map((e) => e.kind)).toEqual(["enqueued", "started"]);
    expect(await importLegacyHandoffs(store, file, T0 + 200)).toBe(0);
    const runtime = new Runtime(store, idleRunner, { clock: { now: () => T0 + 300, monotonic: () => 0 } });
    await runtime.open();
    expect(await store.get("gen-1")).toMatchObject({ status: "waiting", restart: "cut" });
    expect(await store.get("c-run")).toMatchObject({ status: "queued", restart: "rerun", restarts: 1 });
  });

  it("does nothing without a file", async () => {
    const store = await createStore({ kind: "sqlite", path: ":memory:" });
    stores.push(store);
    expect(await importLegacyHandoffs(store, join(tmpdir(), "nope", "room-handoffs.json"), T0)).toBe(0);
  });
});

const NOW = T0 + 1_000;
const idle = { running: new Set<string>(), parked: new Set<string>() };

const queued = {
  "chief-chat": [
    { id: "task-1", sourceBotId: "chief", toBotId: "builder", message: "Build it", depth: 0, queuedAt: T0 + 10, approvalAlreadyGranted: true,
      origin: { kind: "user", request: "Ship it" }, waitAnnounced: true },
    { id: "task-2", sourceBotId: "chief", toBotId: "ops", message: "FYI: shipping tonight", depth: 0, queuedAt: T0 + 20, oneWay: true, targetThreadId: "ops-thread-7" },
  ],
  "bridge-thread": [
    { id: "task-3", sourceBotId: "bridge", toBotId: "tester", message: "Test it", depth: 0, queuedAt: T0 + 30, completionOwner: "external" },
  ],
};
const receipts = [
  { id: "rcpt-denied", sourceThreadId: "chief-chat", toBotId: "ops", toBotName: "Ops", status: "denied", approvalOutcome: "deny", approvalSource: "user",
    result: "Peer approval denied", finishedAt: T0 - 50 },
  { id: "rcpt-done", sourceThreadId: "old-thread", toBotId: "builder", toBotName: "Builder", status: "done", result: "Shipped", finishedAt: T0 - 100 },
  { id: "rcpt-cancelled", sourceThreadId: "old-thread", toBotId: "tester", toBotName: "Tester", status: "cancelled", finishedAt: T0 - 200 },
];

/** A data directory with the two ledger files; `null` leaves a file out. */
function ledgerDir(items: unknown = queued, list: unknown = receipts): string {
  const dir = mkdtempSync(join(tmpdir(), "legacy-ledger-"));
  if (items !== null) writeFileSync(join(dir, "delegations.json"), typeof items === "string" ? items : JSON.stringify(items));
  if (list !== null) writeFileSync(join(dir, "delegation-receipts.json"), typeof list === "string" ? list : JSON.stringify(list));
  return dir;
}

const threads: LegacyThreadResolver = {
  standingThreadOf: (botId) => ({ builder: "builder-standing", tester: "tester-standing" })[botId],
  botOfThread: (threadId) => ({ "old-thread": "old-bot" })[threadId],
};

describe("importLegacyDelegations", () => {
  it("brings queued items and receipts over once, ids kept, one root per source thread, and renames both files", async () => {
    const dir = ledgerDir();
    const store = await createStore({ kind: "sqlite", path: ":memory:" });
    stores.push(store);
    expect(await importLegacyDelegations(store, dir, NOW)).toBe(9);
    expect(existsSync(join(dir, "delegations.json"))).toBe(false);
    expect(existsSync(join(dir, "delegations.json.migrated"))).toBe(true);
    expect(existsSync(join(dir, "delegation-receipts.json"))).toBe(false);
    expect(existsSync(join(dir, "delegation-receipts.json.migrated"))).toBe(true);

    const chiefRoot = (await store.get("legacy-chief-chat"))!;
    expect(chiefRoot).toMatchObject({ status: "waiting", depth: 0, rootId: "legacy-chief-chat", mode: "work", reply: "resume", brief: "", executions: 1,
      origin: { kind: "person", source: "chat", ref: "chief-chat", quote: "Ship it" },
      requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat" },
      assignee: { botId: "chief", destination: { kind: "standing_thread", threadId: "chief-chat" } },
      budgets: { since: NOW, requests: 0, executions: 0, wakes: 0 }, createdAt: T0 + 10, lastActivityAt: NOW, level: "ask", levelSource: "own" });
    expect((await store.events("legacy-chief-chat")).map((e) => e.kind)).toEqual(["enqueued", "started", "waiting"]);
    expect(await store.get("task-1")).toMatchObject({ status: "queued", depth: 1, parentId: "legacy-chief-chat", rootId: "legacy-chief-chat", brief: "Build it",
      mode: "work", reply: "resume", approved: true, executions: 0, createdAt: T0 + 10, lastActivityAt: NOW, level: "ask", levelSource: "own",
      origin: { kind: "person", quote: "Ship it" }, requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat" },
      assignee: { botId: "builder", destination: { kind: "standing_thread", threadId: "" } } });
    expect((await store.get("task-1"))!.requester.runId).toBeUndefined();
    expect((await store.events("task-1")).map((e) => e.kind)).toEqual(["enqueued"]);
    expect(await store.get("task-2")).toMatchObject({ status: "queued", mode: "notify", reply: "none", brief: "FYI: shipping tonight", createdAt: T0 + 20,
      origin: { kind: "outside", source: "chat" }, assignee: { botId: "ops", destination: { kind: "work_thread", threadId: "ops-thread-7" } } });
    expect("approved" in (await store.get("task-2"))!).toBe(false);
    expect(await store.get("legacy-bridge-thread")).toMatchObject({ status: "waiting", reply: "poll",
      requester: { kind: "external_runtime", runId: "bridge-thread", botId: "bridge", threadId: "bridge-thread" },
      assignee: { botId: "bridge", destination: { kind: "standing_thread", threadId: "bridge-thread" } }, origin: { kind: "outside" } });
    expect(await store.get("task-3")).toMatchObject({ status: "queued", mode: "work", reply: "poll", brief: "Test it",
      requester: { kind: "bot_turn", botId: "bridge", threadId: "bridge-thread", runId: "bridge-thread" } });

    expect(await store.get("rcpt-denied")).toMatchObject({ status: "failed", outcome: "denied", outcomeDetail: "legacy receipt: denied", result: "Peer approval denied",
      parentId: "legacy-chief-chat", rootId: "legacy-chief-chat", depth: 1, executions: 0, finishedAt: T0 - 50, reportedAt: T0 - 50, createdAt: T0 - 50,
      brief: "", mode: "work", reply: "resume", requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat" },
      assignee: { botId: "ops", destination: { kind: "standing_thread", threadId: "" } } });
    expect("startedAt" in (await store.get("rcpt-denied"))!).toBe(false);
    expect((await store.events("rcpt-denied")).map((e) => e.kind)).toEqual(["enqueued", "settled", "reported"]);
    const oldRoot = (await store.get("legacy-old-thread"))!;
    expect(oldRoot).toMatchObject({ status: "completed", outcome: "done", depth: 0, createdAt: T0 - 200, finishedAt: T0 - 100, reportedAt: T0 - 100,
      requester: { kind: "bot_turn", botId: "unknown", threadId: "old-thread" }, assignee: { botId: "unknown", destination: { kind: "standing_thread", threadId: "old-thread" } } });
    expect(await store.get("rcpt-done")).toMatchObject({ status: "completed", outcome: "done", result: "Shipped", executions: 1, startedAt: T0 - 100, finishedAt: T0 - 100,
      reportedAt: T0 - 100, parentId: "legacy-old-thread", requester: { kind: "bot_turn", botId: "unknown", threadId: "old-thread" } });
    expect("outcomeDetail" in (await store.get("rcpt-done"))!).toBe(false);
    expect((await store.events("rcpt-done")).map((e) => e.kind)).toEqual(["enqueued", "started", "settled", "reported"]);
    expect(await store.get("rcpt-cancelled")).toMatchObject({ status: "cancelled", outcome: "stopped", outcomeDetail: "legacy receipt: cancelled", result: "", executions: 0 });
    expect((await store.events("rcpt-cancelled")).map((e) => e.kind)).toEqual(["enqueued", "cancelled", "reported"]);
    expect((await store.children("legacy-chief-chat")).map((c) => c.id)).toEqual(["rcpt-denied", "task-1", "task-2"]);
    expect(await checkInvariants(store, idle)).toEqual([]);

    expect(await importLegacyDelegations(store, dir, NOW + 1)).toBe(0);
    expect((await store.all())).toHaveLength(9);

    const runtime = new Runtime(store, idleRunner, { clock: { now: () => NOW + 2, monotonic: () => 0 } });
    await runtime.open();
    await runtime.tick();
    expect(await store.get("legacy-chief-chat")).toMatchObject({ status: "waiting", executions: 1, restarts: 0 });
    expect((await store.get("legacy-chief-chat"))!.restart).toBeUndefined();
    expect(await store.get("legacy-bridge-thread")).toMatchObject({ status: "waiting", restarts: 0 });
    for (const id of ["task-1", "task-2", "task-3"]) expect(await store.get(id)).toMatchObject({ status: "queued", executions: 0, restarts: 0 });
    expect((await store.all()).filter((a) => a.restart !== undefined)).toEqual([]);
    expect(await checkInvariants(store, idle)).toEqual([]);
  });

  it("leaves rows that already exist alone, so a crash between the writes and the rename is harmless", async () => {
    const dir = ledgerDir();
    const store = await createStore({ kind: "sqlite", path: ":memory:" });
    stores.push(store);
    expect(await importLegacyDelegations(store, dir, NOW)).toBe(9);
    // The files come back, as after a crash before the rename.
    writeFileSync(join(dir, "delegations.json"), JSON.stringify(queued));
    writeFileSync(join(dir, "delegation-receipts.json"), JSON.stringify(receipts));
    const before = await store.all();
    expect(await importLegacyDelegations(store, dir, NOW + 5)).toBe(0);
    expect(await store.all()).toEqual(before);
    expect(existsSync(join(dir, "delegations.json"))).toBe(false);
  });

  it("names threads through the host's resolver, and then runs the queue: the requester is resumed, the external runtime polls", async () => {
    const dir = ledgerDir();
    const store = await createStore({ kind: "sqlite", path: ":memory:" });
    stores.push(store);
    const logs: string[] = [];
    expect(await importLegacyDelegations(store, dir, NOW, { threads, log: (line) => logs.push(line) })).toBe(9);
    expect(logs).toEqual([]);
    expect((await store.get("task-1"))!.assignee.destination).toEqual({ kind: "standing_thread", threadId: "builder-standing" });
    expect((await store.get("task-3"))!.assignee.destination).toEqual({ kind: "standing_thread", threadId: "tester-standing" });
    expect((await store.get("task-2"))!.assignee.destination).toEqual({ kind: "work_thread", threadId: "ops-thread-7" });
    expect((await store.get("legacy-old-thread"))!.assignee.botId).toBe("old-bot");
    expect((await store.get("rcpt-done"))!.requester).toEqual({ kind: "bot_turn", botId: "old-bot", threadId: "old-thread" });

    const runs: Assignment[] = [];
    const reports: string[] = [];
    const runner: TurnRunner = {
      ...idleRunner, canStart: () => true,
      run: async (a) => { runs.push(a); return { kind: "completed", text: `${a.assignee.botId} done` }; },
      report: (a) => { reports.push(a.id); },
    };
    const runtime = new Runtime(store, runner, { clock: { now: () => NOW + 10, monotonic: () => 0 } });
    await runtime.open();
    await runtime.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runs.map((a) => a.id).sort()).toEqual(["task-1", "task-2", "task-3"]);
    expect(runs.find((a) => a.id === "task-1")).toMatchObject({ status: "running", executions: 1, level: "ask" });
    await runtime.tick();
    expect(await store.get("legacy-chief-chat")).toMatchObject({ status: "running", executions: 2 });
    const resume = runs.find((a) => a.id === "legacy-chief-chat");
    expect(resume).toBeDefined();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await store.get("legacy-chief-chat")).toMatchObject({ status: "completed", outcome: "done" });
    expect(await store.get("legacy-bridge-thread")).toMatchObject({ status: "completed", outcome: "done", executions: 1 });
    expect((await runtime.poll({ runId: "bridge-thread" })).items.map((i) => i.assignmentId)).toEqual(["task-3"]);
    expect((await runtime.poll({ runId: "bridge-thread" })).items).toEqual([]);
    expect((await store.inbox({ threadId: "chief-chat" })).map((i) => i.assignmentId)).toEqual(["task-1"]);
    expect(reports).toContain("task-2");
    expect(await checkInvariants(store, idle)).toEqual([]);
  });

  it("a queue that awaits nothing (only one-way notices) leaves its root completed, as end() would", async () => {
    const dir = ledgerDir({ "chief-chat": [queued["chief-chat"][1]] }, null);
    const store = await createStore({ kind: "sqlite", path: ":memory:" });
    stores.push(store);
    expect(await importLegacyDelegations(store, dir, NOW)).toBe(2);
    expect(await store.get("legacy-chief-chat")).toMatchObject({ status: "completed", outcome: "done", finishedAt: NOW, reportedAt: NOW });
    expect(await store.get("task-2")).toMatchObject({ status: "queued", mode: "notify", reply: "none" });
    expect(existsSync(join(dir, "delegations.json.migrated"))).toBe(true);
    expect(existsSync(join(dir, "delegation-receipts.json.migrated"))).toBe(false);
    expect(await checkInvariants(store, idle)).toEqual([]);
  });

  it("does nothing without files, skips what it cannot read and says so, and still retires an unreadable file", async () => {
    const store = await createStore({ kind: "sqlite", path: ":memory:" });
    stores.push(store);
    expect(await importLegacyDelegations(store, join(tmpdir(), "nope-ledger"), NOW)).toBe(0);
    const logs: string[] = [];
    const dir = ledgerDir({ "chief-chat": [{ toBotId: "builder" }, queued["chief-chat"][0]], "": [queued["chief-chat"][0]] }, "not json");
    expect(await importLegacyDelegations(store, dir, NOW, { log: (line) => logs.push(line) })).toBe(2);
    expect(await store.get("task-1")).toBeDefined();
    expect(logs.some((line) => /delegation-receipts\.json is not readable JSON/.test(line))).toBe(true);
    expect(logs.some((line) => /an item of chief-chat was skipped/.test(line))).toBe(true);
    expect(existsSync(join(dir, "delegations.json.migrated"))).toBe(true);
    expect(existsSync(join(dir, "delegation-receipts.json.migrated"))).toBe(true);
    expect(await checkInvariants(store, idle)).toEqual([]);
  });
});
