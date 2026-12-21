import { afterEach, describe, expect, it } from "vitest";

import { summarizeDelegated } from "./delegated-work.ts";
import { Runtime } from "./runtime.ts";
import { openRuntimeStore, type RuntimeStore } from "./store.ts";
import { FakeClock } from "./testing/fake-clock.ts";
import { complete, fail, FakeRunner, handOut, type ChildSpec } from "./testing/fake-runner.ts";
import type { Assignment } from "./types.ts";

const BOTS = { chief: { name: "Chief" }, dev: { name: "Dev" } };

const base: Assignment = {
  id: "root", rootId: "root", depth: 0,
  origin: { kind: "person", source: "chat", ref: "chief-chat", quote: "Ship it" },
  requester: { kind: "person", threadId: "chief-chat" },
  assignee: { botId: "chief", destination: { kind: "standing_thread", threadId: "chief-chat" } },
  mode: "work", reply: "resume", brief: "Ship it", status: "running", level: "ask", levelSource: "own",
  executions: 1, restarts: 0, createdAt: 1_000, lastActivityAt: 1_000, result: "", rework: false, version: 1,
};

const child = (id: string, patch: Partial<Assignment> = {}): Assignment => ({
  ...base, id, parentId: "root", depth: 1, requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat" },
  assignee: { botId: "dev", destination: { kind: "work_thread", threadId: `${id}-thread` } }, executions: 1, ...patch,
});

describe("delegated-work summary", () => {
  it("ignores optional consultations and notices", () => {
    expect(summarizeDelegated([
      child("consult", { mode: "consult", status: "failed", outcome: "provider_error" }),
      child("notice", { mode: "notify", reply: "none", status: "failed", outcome: "provider_error" }),
    ])).toBeUndefined();
  });

  it("counts each logical request once and lets the latest rework attempt decide", () => {
    const brief = "Build the report";
    const first = child("first", { brief, status: "failed", outcome: "provider_error" });
    const rework = child("rework", { brief, assignee: first.assignee, status: "completed", outcome: "done", rework: true, createdAt: 2_000 });
    expect(summarizeDelegated([first, rework])).toEqual({
      outcome: "satisfied", required: 1, satisfied: 1, failed: 0, pending: 0, failedIds: [],
    });
  });

  it("keeps failure when an unrelated request succeeds, and treats nested failures as unsatisfied", () => {
    const failed = child("a", { brief: "A", status: "failed", outcome: "provider_error" });
    const unrelated = child("b", { brief: "B", status: "completed", outcome: "done" });
    expect(summarizeDelegated([failed, unrelated])).toEqual({
      outcome: "failed", required: 2, satisfied: 1, failed: 1, pending: 0, failedIds: ["a"],
    });
    const nested = child("nested", {
      brief: "C", status: "completed", outcome: "done",
      delegatedWork: { outcome: "failed", required: 1, satisfied: 0, failed: 1, pending: 0, failedIds: ["grandchild"] },
    });
    expect(summarizeDelegated([nested])).toEqual({
      outcome: "failed", required: 1, satisfied: 0, failed: 1, pending: 0, failedIds: ["nested"],
    });
  });

  it("reports pending while any required request has no terminal attempt", () => {
    expect(summarizeDelegated([
      child("done", { brief: "A", status: "completed", outcome: "done" }),
      child("live", { brief: "B", status: "running", executions: 1 }),
    ])).toEqual({
      outcome: "pending", required: 2, satisfied: 1, failed: 0, pending: 1, failedIds: [],
    });
  });
});

const stores: RuntimeStore[] = [];
const worlds: Array<{ rt: Runtime; store: RuntimeStore }> = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.rt.close();
  for (const store of stores.splice(0)) store.close();
});
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function world() {
  const store = openRuntimeStore(":memory:");
  stores.push(store);
  const runner = new FakeRunner(BOTS);
  const rt = new Runtime(store, runner, { clock: new FakeClock(), log: () => {} });
  runner.attach(rt);
  runner.lookup = (id) => store.get(id);
  rt.open();
  worlds.push({ rt, store });
  return { rt, store, runner };
}

async function drain(w: ReturnType<typeof world>): Promise<void> {
  let last = "";
  for (let i = 0; i < 80; i++) {
    await flush();
    w.rt.tick();
    await flush();
    const now = w.store.all().map((a) => `${a.id}:${a.status}:${a.executions}:${a.delegatedWork?.outcome ?? ""}`).join("|");
    if (now === last) return;
    last = now;
  }
  throw new Error("runtime did not settle");
}

const rootRequest = {
  origin: base.origin,
  requester: base.requester,
  assignee: base.assignee,
  brief: base.brief,
  level: "ask" as const,
};

const work = (brief: string, rework = false): ChildSpec => ({
  assignee: { botId: "dev", destination: { kind: "work_thread", threadId: "dev-work" } },
  brief, rework,
});

describe("delegated-work runtime", () => {
  it("keeps a completed root's turn outcome separate from a failed required child", async () => {
    const w = world();
    const root = w.rt.begin(rootRequest);
    expect(w.rt.enqueue(w.runner.childRequest(root, work("Build"))).ok).toBe(true);
    w.rt.end(root.id, { ok: true, text: "handed out" });
    w.runner.script("dev", fail("provider_error", "worker failed"));
    w.runner.script("chief", complete("I passed on the failure."));
    await drain(w);
    const finished = w.store.get(root.id)!;
    const kids = w.store.children(root.id);
    expect(finished).toMatchObject({ status: "completed", outcome: "done" });
    expect(finished.delegatedWork).toEqual({
      outcome: "failed", required: 1, satisfied: 0, failed: 1, pending: 0, failedIds: [kids[0]!.id],
    });
    expect(kids).toHaveLength(1);
    expect(w.runner.runs(root.id)).toHaveLength(1);
    const old = w.store.get(root.id)!;
    delete old.delegatedWork;
    w.store.update(old);
    expect(w.rt.status(root.id)?.assignment.delegatedWork).toEqual({
      outcome: "failed", required: 1, satisfied: 0, failed: 1, pending: 0, failedIds: [kids[0]!.id],
    });
  });

  it("clears the current failure after a successful rework while retaining the failed attempt", async () => {
    const w = world();
    const root = w.rt.begin(rootRequest);
    expect(w.rt.enqueue(w.runner.childRequest(root, work("Build"))).ok).toBe(true);
    w.rt.end(root.id, { ok: true, text: "handed out" });
    w.runner.script("dev", fail("provider_error", "first attempt failed"), complete("built on rework"));
    w.runner.script("chief", handOut([work("Build", true)], complete("sent rework")), complete("rework arrived"));
    await drain(w);
    const finished = w.store.get(root.id)!;
    const kids = w.store.children(root.id);
    expect(kids.map((kid) => kid.status)).toEqual(["failed", "completed"]);
    expect(finished).toMatchObject({ status: "completed", outcome: "done" });
    expect(finished.delegatedWork).toEqual({
      outcome: "satisfied", required: 1, satisfied: 1, failed: 0, pending: 0, failedIds: [],
    });
  });

  it("leaves an old failure intact after an unrelated request succeeds", async () => {
    const w = world();
    const root = w.rt.begin(rootRequest);
    expect(w.rt.enqueue(w.runner.childRequest(root, work("A"))).ok).toBe(true);
    w.rt.end(root.id, { ok: true, text: "handed out" });
    w.runner.script("dev", fail("provider_error", "A failed"), complete("B done"));
    w.runner.script("chief", handOut([work("B")], complete("sent B")), complete("B arrived"));
    await drain(w);
    const finished = w.store.get(root.id)!;
    const failed = w.store.children(root.id).find((kid) => kid.status === "failed")!;
    expect(finished.delegatedWork).toEqual({
      outcome: "failed", required: 2, satisfied: 1, failed: 1, pending: 0, failedIds: [failed.id],
    });
  });
});
