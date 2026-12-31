import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { workflowReviewCases, type WorkflowOrigin, type WorkflowView } from "../../shared/workflows.ts";
import type { BoardItem } from "../../shared/board.ts";
import { callRoute } from "../routes/call-route.ts";
import { createWorkflowRoutes } from "../routes/workflows.ts";
import { prepareExecution, recordCheck } from "./evidence.ts";
import type { OutcomeSource } from "./outcomes.ts";
import { createWorkflowStore, type WorkflowScope } from "./store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const rule = { when: "agency recruiting", doThis: "downrank client jobs", reason: "target direct buyers" };
const routine = { kind: "routine", routineId: "daily" } as const;
const run = { routineId: "daily", id: "run", botId: "bot", status: "completed", createdAt: Date.now() } as const;
const auth = { kind: "loopback", scopes: ["admin"], desktopViewer: true } as const;

async function fixture(origin: WorkflowOrigin = routine, source: OutcomeSource = { kind: "routine", runs: [run] }) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-evidence-"));
  const store = createWorkflowStore(join(dir, "workflows.sqlite"));
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const shared = origin.kind === "work";
  const scope: WorkflowScope = { tenant: "test", actor: "me", audience: shared
    ? { kind: "room", groupId: origin.groupId } : { kind: "private", personKey: "me" } };
  const binding = store.bind(scope, origin, { owner: "me", botId: "bot" });
  const { id } = binding;
  const state = { source, visible: true, edit: true, actor: "me", revoke: false };
  let calls = 0;
  const route = createWorkflowRoutes({ tenant: scope.tenant, store: () => store,
    usage: async () => { if (state.revoke) state.visible = false; return []; },
    compareModel: () => ({ fingerprint: "test", costUsd: null,
      generate: async () => JSON.stringify([calls++ ? "downrank" : "keep", "keep", "ask", "exclude"]) }),
    resolve: () => !state.visible ? undefined : { scope: { ...scope, actor: state.actor }, canEdit: state.edit,
      source: state.source, teaching: state.edit ? { botId: "bot", skills: () => [], returned: shared ?
        { at: 10, feedback: "private feedback", updatedAt: 20 } : undefined } : undefined },
  });
  const base = "/api/workflows/" + id;
  const post = (action: string, input: unknown, requestId: string, expectedRevision = 1) =>
    callRoute(route, { method: "POST", path: base + "/" + action, auth, body: { requestId, expectedRevision, input } });
  const input = { draft: rule, ...(shared && { shared: true, deliveryAt: 10 }) };
  const preview = await post("lessons", { ...input, mode: "preview" }, "preview");
  const saved = await post("lessons", { ...input, mode: "save", previewToken: preview.body.previewToken }, "save");
  const lessonId = saved.body.id;
  const report = await post("compare", { lessonId, cases: workflowReviewCases }, "compare");
  expect((await post("apply-lesson", { lessonId, comparisonId: report.body.id }, "apply")).status).toBe(200);
  const target = { scope, binding, botId: "bot", threadId: "execution", key: run.id };
  const prepare = (key = run.id as string) => prepareExecution(store, () => state.visible ? { ...target, key } : undefined);
  const get = async (path = base + "/results") => {
    const reply = await callRoute(route, { method: "GET", auth, path });
    return { ...reply, body: reply.body as unknown as WorkflowView & { workflows: unknown[] } };
  };
  return { store, scope, binding, state, prepare, get, post, lessonId, undo: () => post("undo-lesson", { lessonId }, "undo", 2) };
}

it("reports availability only after dispatch, and a check failure never implies change", async () => {
  const f = await fixture();
  const turn = f.prepare();
  expect(turn.prompt).toContain(rule.doThis);
  turn.dispatch();
  const result = (await f.get()).body.results[0];
  expect(result.evidence).toEqual({ rule, revision: 2, lessonId: f.lessonId, status: "available", source: routine, canUndo: true });
  recordCheck(f.store, f.scope, f.binding.id, result.id, { passed: false });
  expect((await f.get()).body.results[0].evidence).toMatchObject({ status: "checked", check: "failed" });
});

it("requires a successful deterministic comparison with differing input and output to claim change", async () => {
  const f = await fixture();
  f.prepare().dispatch();
  const result = (await f.get()).body.results[0];
  recordCheck(f.store, f.scope, f.binding.id, result.id, { passed: true, before: "keep", after: "keep" });
  expect((await f.get()).body.results[0].evidence?.status).toBe("checked");
  expect(() => recordCheck(f.store, f.scope, f.binding.id, result.id, { passed: true, before: "keep", after: "downrank" }))
    .toThrow();
});

it("retains a deterministic difference across an identical replay", async () => {
  const f = await fixture();
  f.prepare().dispatch();
  const result = (await f.get()).body.results[0];
  for (let attempt = 0; attempt < 2; attempt++) {
    recordCheck(f.store, f.scope, f.binding.id, result.id, { passed: true, before: "keep", after: "downrank" });
  }
  expect((await f.get()).body.results[0].evidence?.status).toBe("changed");
});

it("holds an immutable revision through undo and restart, binding a hidden report copy only once", async () => {
  const f = await fixture();
  const turn = f.prepare();
  expect((await f.undo()).status).toBe(200);
  turn.dispatch();
  f.store.close();
  expect(f.prepare().prompt).toBe(turn.prompt);
  expect((await f.get()).body.results[0].evidence?.canUndo).toBe(false);
  const next = f.prepare("next");
  expect(next.prompt).toBe("");
  next.dispatch();
  f.state.source = { kind: "routine", runs: [
    { ...run, report: { state: "posted", threadId: "elsewhere", messageId: "copy" } },
    { ...run, id: "next", finishedAt: Date.now() + 1 },
  ] };
  const page = (await f.get()).body;
  expect(page.total).toBe(2);
  expect(page.results[0].revision).toBe(3);
  expect(page.results[0].evidence).toBeUndefined();
  expect(page.results[1]).toMatchObject({ revision: 2, evidence: { revision: 2, rule } });
});

it("stops a revoked dispatch and rechecks access after reading the usage ledger", async () => {
  const f = await fixture();
  const turn = f.prepare();
  f.state.visible = false;
  expect(() => turn.dispatch()).toThrow();
  f.state.visible = true;
  f.prepare().dispatch();
  expect((await f.get()).body.results[0].evidence?.rule).toEqual(rule);
  f.state.revoke = true;
  const hidden = await f.get();
  expect(hidden.status).toBe(404);
  expect(JSON.stringify(hidden.body)).not.toContain(rule.reason);
});

it("matches the exact request on the active branch and resolves follow-up menus", async () => {
  const origin = { kind: "message", botId: "bot", threadId: "execution", messageId: "original" } as const;
  const f = await fixture(origin, { kind: "message", at: Date.now(), replies: [
    { requestMessageId: "request", messageId: "answer", at: Date.now() + 1 },
    { requestMessageId: "other", messageId: "other", at: Date.now() + 2 },
  ] });
  f.prepare("request").dispatch();
  const list = await f.get("/api/workflows?threadId=execution&messageId=answer");
  expect(list.body.workflows).toMatchObject([{ id: f.binding.id }]);
  const page = (await f.get()).body;
  expect(page.total).toBe(2);
  expect(page.results[0]).toMatchObject({ messageId: "answer", evidence: { source: origin } });
  expect(page.results[1].evidence).toBeUndefined();
  f.state.source = { kind: "message", at: Date.now() };
  expect((await f.get("/api/workflows?threadId=execution&messageId=answer")).body.workflows).toEqual([]);
});

it("shows only a shared approved rule to another room member, and only for the bot's own delivery", async () => {
  const origin = { kind: "work", groupId: "room", threadId: "execution" } as const;
  const item: BoardItem = { ...origin, state: "done", needs: [], labels: {}, attempts: 1, title: "", createdAt: 0,
    createdBy: { kind: "person", id: "me", name: "" }, updatedAt: Date.now(),
    handoff: { phase: "approved", review: true, target: { kind: "bot", id: "bot" },
      deliveries: [{ at: Date.now(), by: "other", text: "private response" }, { at: Date.now(), by: "bot", text: "" }] } };
  const f = await fixture(origin, { kind: "work", item });
  f.prepare(JSON.stringify([2, "bot"])).dispatch();
  f.state.actor = "colleague";
  f.state.edit = false;
  const page = (await f.get()).body;
  expect(page.results[0].evidence).toMatchObject({ rule, canUndo: false, status: "available" });
  expect(page.results[0].evidence?.lessonId).toBeUndefined();
  expect(page.results[0].evidence?.source).toBeUndefined();
  expect(page.results[1].evidence).toBeUndefined();
  expect(JSON.stringify(page)).not.toContain("private");
});

it("retains an inactive branch's receipt and review without exposing it on the active branch", async () => {
  const origin = { kind: "message", botId: "bot", threadId: "execution", messageId: "original" } as const;
  const reply = { requestMessageId: "question", messageId: "answer", at: Date.now() + 1 };
  const branch = { kind: "message", at: Date.now(), replies: [reply] } as const;
  const f = await fixture(origin, branch);
  f.prepare("question").dispatch();
  const path = "/api/workflows/" + f.binding.id + "/results?messageId=answer";
  const index = "/api/workflows?threadId=execution&messageId=answer";
  const receipt = (await f.get(path)).body.results[0];
  const review = { resultId: receipt.id, version: receipt.version, verdict: "accepted" };
  expect((await f.post("outcomes", review, "review", 2)).status).toBe(200);

  f.state.source = { ...branch, replies: [], messageExists: () => true };
  expect((await f.get()).body).toMatchObject({ total: 1, summary: { accepted: 0, reviewed: 0 } });
  expect((await f.get(index)).body.workflows).toEqual([]);
  expect((await f.get(path)).body.results).toEqual([]);
  const replay = await f.post("outcomes", review, "review", 2);
  f.state.source = { ...branch, replies: [{ ...reply, messageId: "other" }], messageExists: () => true };
  expect((await f.get(index.replace("answer", "other"))).body.workflows).toEqual([]);
  expect((await f.get()).body.total).toBe(1);
  f.store.close();
  f.state.source = branch;
  expect((await f.get(path)).body.results).toMatchObject([
    { id: receipt.id, evidence: { rule, revision: 2 }, verdict: "accepted" },
  ]);
  expect((await f.get(index)).body.workflows).toHaveLength(1);
  expect(replay.status).toBe(404);

  f.state.source = { ...branch, replies: [], messageExists: () => false };
  await f.get();
  expect(f.store.db.prepare("SELECT count(*) n FROM workflow_uses").get()?.n).toBe(0);
  expect(f.store.db.prepare("SELECT count(*) n FROM workflow_outcomes").get()?.n).toBe(0);
});
