import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { BoardItem } from "../../shared/board.ts";
import type { UsageRow } from "../usage-ledger.ts";
import { createWorkflowStore, type WorkflowStore } from "./store.ts";
import { readOutcomes, reconcile, recordDownstream, recordOutcome } from "./outcomes.ts";

const scope = { tenant: "local", actor: "a", audience: { kind: "private", personKey: "a" } } as const;
const team = { ...scope, audience: { kind: "room", groupId: "room" } } as const;
const origin = { kind: "routine", routineId: "daily" } as const;
const routine = () => store.bind(scope, origin, { owner: "a", botId: "bot" });
const run = { id: "r", routineId: "daily", botId: "bot", status: "completed", createdAt: 10 } as const;
const source = { kind: "routine", runs: [run] } as const;
let dir: string;
let path: string;
let now: number;
let store: WorkflowStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "outcomes-"));
  path = join(dir, "workflows.sqlite");
  now = 100;
  store = createWorkflowStore(path, () => now);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it("records one verdict per delivery, with independent execution state, reply and retry history", () => {
  const binding = routine();
  const history = { ...source, runs: [run, { ...run, id: "other", status: "failed" as const, createdAt: 5 }] };
  reconcile(store, scope, binding, history);
  const page = readOutcomes(store, scope, binding);
  expect(page).toMatchObject({ total: 2, summary: { unreviewed: 1, accepted: 0, priced: 0, costUsd: null } });
  const { id, version } = page.results[0];
  const mutation = { expectedRevision: 1, requestId: "save", input: { resultId: id, version, verdict: "changes", activeMs: 20 } } as const;
  const saved = recordOutcome(store, scope, binding, mutation);
  expect(recordOutcome(store, scope, binding, mutation)).toEqual(saved);
  expect(recordOutcome(store, scope, binding, { ...mutation, requestId: "again" })).toEqual(saved);
  expect(() => recordOutcome(store, scope, binding, { ...mutation, requestId: "other", input: { ...mutation.input, verdict: "accepted" } }))
    .toThrow(expect.objectContaining({ status: 409 }));
  expect(store.db.prepare("SELECT count(*) n FROM workflow_outcomes").get()).toEqual({ n: 1 });
  recordDownstream(store, scope, binding, { resultId: id, eventId: "reply", state: "replied", at: now });
  reconcile(store, scope, binding, history);
  expect(readOutcomes(store, scope, binding)).toMatchObject({
    summary: { accepted: 0, reviewed: 1, activeMs: 20, unreviewed: 0 },
    results: [{ status: "completed", verdict: "changes", downstream: "replied", costUsd: null }, { status: "failed" }],
  });
  store.forget(scope.tenant, { personKey: scope.actor });
  expect(() => recordOutcome(store, scope, binding, mutation)).toThrow(expect.objectContaining({ status: 404 }));
  expect(store.db.prepare("SELECT count(*) n FROM workflow_outcomes").get()).toEqual({ n: 0 });
});

it("recovers a return and approval from Work once, then reverses on reopening without copying feedback", () => {
  const work = { kind: "work", groupId: "room", threadId: "t" } as const;
  const binding = store.bind(team, work, { owner: "a" });
  const delivery = { at: 10, by: "b", text: "private delivery", reviewer: "a", feedback: "private feedback" };
  const item: BoardItem = {
    groupId: "room", threadId: "t", createdAt: 5, updatedAt: 20, title: "", state: "ready", attempts: 0,
    needs: [], labels: {}, createdBy: { kind: "person", id: "a", name: "a" },
    handoff: { target: { kind: "bot", id: "bot" }, review: true, phase: "returned", deliveries: [delivery] },
  };
  const sync = () => reconcile(store, team, binding, { kind: "work", item });
  sync();
  expect(readOutcomes(store, team, binding).results[0].verdict).toBe("changes");
  item.handoff!.deliveries.push({ at: 30, by: "b", text: "answer", reviewer: "a" });
  item.handoff!.phase = "approved";
  item.state = "done";
  item.updatedAt = 40;
  store.close();
  store = createWorkflowStore(path, () => now);
  sync();
  sync();
  expect(readOutcomes(store, team, binding)).toMatchObject({
    total: 2, summary: { accepted: 1, reviewed: 1, firstPass: 0, revisions: 1 },
    results: [{ version: 2, verdict: "accepted" }, { version: 1, verdict: "changes" }],
  });
  expect(readFileSync(path).includes("private")).toBe(false);
  item.handoff!.phase = "assigned";
  item.state = "ready";
  item.updatedAt++;
  sync();
  sync();
  expect(readOutcomes(store, team, binding)).toMatchObject({ summary: { accepted: 0, reviewed: 1, unreviewed: 0 }, results: [{ verdict: "reversed" }, {}] });
  expect(store.db.prepare("SELECT count(*) n FROM workflow_outcomes").get()).toEqual({ n: 3 });
});

it("prices a parent trace once, keeping local, subscription, missing prices and unrelated rows distinct", () => {
  const binding = routine();
  reconcile(store, scope, binding, { ...source, runs: [run, { ...run, id: "child", createdAt: 2 }] });
  const row: UsageRow = {
    at: "1970-01-01T00:00:00.010Z", botId: "bot", botName: "", threadId: "root", instanceId: "server", driverKind: "",
    model: "model", input: 1, output: 1, turnId: "one", billing: "metered", costUsd: 1,
    trigger: { kind: "routine", routineId: "daily", runId: run.id },
  };
  const child: UsageRow = {
    ...row, threadId: "child", parent: { threadId: "root", turnId: "one" }, trigger: { kind: "routine", runId: "child" }, costUsd: 2,
  };
  const usage: UsageRow[] = [child, row, row, { ...child, turnId: "sub", billing: "subscription" },
    { ...child, turnId: "local", billing: "local" }, { ...child, turnId: "unpriced", costUsd: null },
    { ...row, threadId: "unrelated", trigger: { kind: "user" }, costUsd: 100 }];
  expect(readOutcomes(store, scope, binding, usage)).toMatchObject({
    summary: { metered: 3, local: 1, subscription: 1, unknown: 1, priced: 1, costUsd: 3 },
    results: [{ runId: "r", costUsd: 3 }, { runId: "child", costUsd: null }],
  });
});

it("expires event detail, excludes missing runs and never replays an expired review", () => {
  const binding = routine();
  reconcile(store, scope, binding, source);
  const { id, version } = readOutcomes(store, scope, binding).results[0];
  recordOutcome(store, scope, binding, { expectedRevision: 1, requestId: "once", input: { resultId: id, version, verdict: "accepted" } });
  now += 91 * 86_400_000;
  reconcile(store, scope, binding, source);
  expect(readOutcomes(store, scope, binding).total).toBe(0);
  expect(store.db.prepare("SELECT count(*) n FROM workflow_outcomes").get()).toEqual({ n: 0 });
  expect(store.get(scope, binding.id)).toEqual(binding);
  reconcile(store, scope, binding, { ...source, runs: [{ ...run, id: "new", createdAt: now }] });
  expect(readOutcomes(store, scope, binding).total).toBe(1);
  reconcile(store, scope, binding, { ...source, runs: [] });
  expect(readOutcomes(store, scope, binding).total).toBe(0);
});

it("matches an exact posted message and purges references on deletion without storing the execution thread", () => {
  const binding = routine();
  const posted = { state: "posted", threadId: "visible", messageId: "answer" } as const;
  const attempt = { ...run, threadId: "private-execution", report: posted };
  reconcile(store, scope, binding, { kind: "routine", runs: [attempt] });
  expect(store.db.prepare("SELECT threadId,messageId FROM workflow_results").get())
    .toEqual({ threadId: "visible", messageId: "answer" });
  expect(readFileSync(path).includes("private-execution")).toBe(false);
  store.forget(scope.tenant, { threadId: "visible" });
  expect(readOutcomes(store, scope, binding).total).toBe(0);
  const msg = store.bind(scope, { kind: "message", botId: "bot", threadId: "visible", messageId: "another" }, { owner: "a" });
  reconcile(store, scope, msg, { kind: "message", at: 20, turnId: "turn" });
  expect(readOutcomes(store, scope, msg).total).toBe(1);
  store.forget(scope.tenant, { threadId: "visible" });
  expect(() => readOutcomes(store, scope, msg)).toThrow(expect.objectContaining({ status: 404 }));
});

it("rejects stale, invisible and failed attempts, and pages without changing totals", () => {
  const binding = routine();
  const runs = Array.from({ length: 55 }, (_, index) => ({ ...run, id: String(index), createdAt: index }));
  reconcile(store, scope, binding, { ...source, runs: [...runs, { ...run, status: "failed", createdAt: 60 }] });
  const page = readOutcomes(store, scope, binding, [], 0, 1000);
  expect(page.results).toHaveLength(50);
  expect(page.summary.unreviewed).toBe(55);
  expect(readOutcomes(store, scope, binding, [], 50).results).toHaveLength(6);
  const save = (resultId: string, version: number) => recordOutcome(store, scope, binding, {
    expectedRevision: 1, requestId: "request", input: { resultId, version, verdict: "accepted" },
  });
  expect(() => save(page.results[0].id, 1)).toThrow(expect.objectContaining({ status: 409 }));
  expect(() => save(page.results[1].id, 2)).toThrow(expect.objectContaining({ status: 409 }));
  expect(() => save("missing", 1)).toThrow(expect.objectContaining({ status: 404 }));
  expect(save(page.results[1].id, 1).summary).toMatchObject({ accepted: 1, firstPass: 1, reviewed: 1 });
});

it("never allocates cost to a child workflow when its parent belongs to another workflow, in either ledger order", () => {
  const binding = routine();
  reconcile(store, scope, binding, source);
  const parent: UsageRow = {
    at: "1970-01-01T00:00:00.010Z", botId: "bot", botName: "", threadId: "root", instanceId: "server", driverKind: "",
    model: "model", input: 1, output: 1, turnId: "root", billing: "metered", costUsd: 1,
    trigger: { kind: "routine", routineId: "other", runId: "parent" },
  };
  const child: UsageRow = {
    ...parent, threadId: "child", turnId: "child", parent: { threadId: "root", turnId: "root" },
    trigger: { kind: "routine", runId: "r" }, costUsd: 2,
  };
  expect(readOutcomes(store, scope, binding, [parent, child]).summary.costUsd).toBeNull();
  expect(readOutcomes(store, scope, binding, [child, parent]).summary.costUsd).toBeNull();
});

it("purges expired records of inactive workflows on reopen and marks the gap", () => {
  const binding = routine();
  reconcile(store, scope, binding, source);
  store.close();
  now += 91 * 86_400_000;
  store = createWorkflowStore(path, () => now);
  expect(store.db.prepare("SELECT count(*) n FROM workflow_results").get()).toEqual({ n: 0 });
  expect(readOutcomes(store, scope, binding).summary).toMatchObject({ hasGaps: true });
});

it("counts all distinct model shares exactly once per billed turn, including mixed billing", () => {
  const binding = routine();
  reconcile(store, scope, binding, source);
  const local: UsageRow = {
    at: "1970-01-01T00:00:00.010Z", botId: "bot", botName: "", threadId: "root", instanceId: "server", driverKind: "",
    model: "local", input: 1, output: 1, turnId: "one", billing: "local", costUsd: null,
    trigger: { kind: "routine", routineId: "daily", runId: run.id },
  };
  const a: UsageRow = { ...local, model: "first", billing: "metered", costUsd: 1 };
  const b = { ...a, model: "second", costUsd: 2 };
  const usage = [local, a, b, { ...b }, { ...a }];
  const result = readOutcomes(store, scope, binding, usage);
  expect(result).toMatchObject({ summary: { local: 1, metered: 1, priced: 1, costUsd: 3 }, results: [{ costUsd: 3 }] });
  expect(readOutcomes(store, scope, binding, [...usage].reverse())).toEqual(result);
});

it("lets an owner re-rate after Undo without reviving a stale phone decision or first-pass credit", () => {
  const binding = routine();
  reconcile(store, scope, binding, source);
  const { id } = readOutcomes(store, scope, binding).results[0];
  const send = (version: number, requestId: string, verdict: "accepted" | "changes" | "reversed") =>
    recordOutcome(store, scope, binding, { expectedRevision: 1, requestId, input: { resultId: id, version, verdict } });
  expect(send(1, "useful", "accepted").summary.firstPass).toBe(1);
  const undone = send(1, "undo", "reversed");
  expect(undone.results[0]).toMatchObject({ version: 2, verdict: "reversed" });
  expect(undone.summary).toMatchObject({ reviewed: 0, unreviewed: 1, firstPass: 0, accepted: 0 });
  expect(send(1, "undo", "reversed")).toEqual(undone);
  expect(() => send(1, "phone", "changes")).toThrow(expect.objectContaining({ status: 409 }));
  expect(send(2, "changed", "changes").results[0].verdict).toBe("changes");
  expect(send(2, "undo-again", "reversed").results[0].version).toBe(3);
  reconcile(store, scope, binding, source);
  expect(send(3, "useful-again", "accepted").summary).toMatchObject({ reviewed: 1, accepted: 1, firstPass: 0 });
  expect(() => send(1, "stale-undo", "reversed")).toThrow(expect.objectContaining({ status: 409 }));
  expect(store.db.prepare("SELECT version FROM workflow_results").get()).toEqual({ version: 1 });
});
