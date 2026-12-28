import { mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { CLAIM_MS, createAutomationQueues } from "./automation-queues.ts";
import { requiredScope, serviceAllowed } from "./request-auth.ts";
import { excludedWorkspaceAuthPath } from "./workspace-backup-policy.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-queue-"));
  const path = join(dir, "automation-queues.db");
  let now = Date.now();
  const store = createAutomationQueues(path, () => now);
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { id, producer, worker } = store.create("orders");
  const send = (key: string, data = '{"value": 100}') => store.enqueue(id, producer, key, Buffer.from(data));
  const take = (key: string) => store.claim(id, worker, key);
  const finish = (job: string, claimId: string, action: "done" | "retry" | "review") =>
    store.settle(id, job, action, { token: worker, claimId });
  return { store, path, id, producer, worker, send, take, finish, advance: (ms: number) => { now += ms; } };
}

it("keeps one FIFO head over restart and recovers a lost claim and completion response", () => {
  const f = fixture();
  const a = f.send("one"), b = f.send("two");
  const claim = f.take("A");
  expect(claim).toMatchObject({ status: "claimed", id: a.id, attempt: 1 });
  f.store.close();
  expect(f.take("B")).toEqual({ status: "busy" });
  expect(f.take("A")).toEqual(claim);
  expect(f.send("one")).toEqual({ id: a.id, duplicate: true });
  expect(() => f.send("one", "{}")).toThrow("different content");
  expect(() => f.finish(a.id, "B", "done")).toThrow("no longer current");
  expect(() => f.finish(b.id, "A", "done")).toThrow("no longer current");
  f.finish(a.id, "A", "done");
  f.store.close();
  expect(f.take("B")).toMatchObject({ id: b.id });
  expect(f.finish(a.id, "A", "done")).toEqual({ status: "done" });
  expect(f.store.inspect(f.id).pending).toBe(1);
  expect(f.send("one").duplicate).toBe(true);
});

it("holds an interrupted purchase across restart until an admin reconciles it", () => {
  const f = fixture();
  const a = f.send("first"), b = f.send("second");
  f.take("A");
  f.store.close();
  f.advance(CLAIM_MS);
  expect(() => f.finish(a.id, "A", "done")).toThrow();
  expect(f.take("new")).toEqual({ status: "review", id: a.id });
  expect(f.store.inspect(f.id).history[0]?.action).toBe("expired");
  const review = { reviewId: f.store.inspect(f.id).head!.reviewId! };
  expect(() => f.store.settle(f.id, b.id, "skip", review)).toThrow();
  expect(f.store.settle(f.id, a.id, "retry", review)).toEqual({ status: "queued" });
  expect(f.take("B")).toMatchObject({ id: a.id });
  expect(() => f.finish(a.id, "A", "done")).toThrow();
  f.finish(a.id, "B", "review");
  expect(() => f.store.settle(f.id, a.id, "retry", review)).toThrow();
  f.store.settle(f.id, a.id, "done", { reviewId: f.store.inspect(f.id).head!.reviewId! });
  expect(f.take("C")).toMatchObject({ id: b.id });
});

it("backs off explicit safe retries and stops after four attempts", () => {
  const f = fixture();
  const job = f.send("first");
  for (let i = 1; i <= 4; i++) {
    expect(f.take(String(i))).toMatchObject({ status: "claimed", attempt: i });
    expect(f.finish(job.id, String(i), "retry").status).toBe(i < 4 ? "queued" : "review");
    if (i < 4) {
      expect(f.take("early").status).toBe("waiting");
      f.advance(5000 * 2 ** (i - 1));
    }
  }
  expect(f.take("again").status).toBe("review");
  f.store.settle(f.id, job.id, "skip", { reviewId: f.store.inspect(f.id).head!.reviewId! });
  expect(f.take("new").status).toBe("empty");
  expect(f.send("first").duplicate).toBe(true);
});

it("limits pending work, keeps receipts when full and never drops unfinished identities", () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) f.send(String(i));
  f.advance(31 * 86_400_000);
  expect(() => f.send("overflow")).toThrow("capacity");
  expect(f.send("0").duplicate).toBe(true);
  expect(f.store.inspect(f.id).pending).toBe(100);
});

it("isolates queue credentials, rotation, pause and deletion", () => {
  const f = fixture();
  const other = f.store.create("another");
  expect(() => f.store.claim(other.id, f.worker, "A")).toThrow("credential");
  expect(() => f.store.claim(f.id, f.producer, "A")).toThrow("credential");
  const job = f.send("one");
  f.store.manage(f.id, "pause");
  expect(f.send("one").duplicate).toBe(true);
  expect(() => f.send("two")).toThrow("paused");
  expect(f.take("A").status).toBe("paused");
  expect(() => f.store.manage(f.id, "delete")).toThrow("pending");
  f.store.manage(f.id, "resume");
  f.store.manage(f.id, "producer");
  expect(() => f.send("two")).toThrow("credential");
  f.take("A");
  f.finish(job.id, "A", "done");
  f.store.manage(f.id, "delete");
  expect(() => f.take("B")).toThrow("credential");
});

it("stores ciphertext, rejects missing keys without consuming the head and removes completed bodies", () => {
  const f = fixture();
  const body = '{"amount":9007199254740993, "note":"synthetic private order"}';
  const job = f.send("private-key", body);
  const file = readFileSync(f.path);
  for (const sensitive of ["private-key", "synthetic private order", f.producer, f.worker]) {
    expect(file.includes(sensitive)).toBe(false);
    expect(JSON.stringify(f.store.inspect(f.id))).not.toContain(sensitive);
  }
  expect(f.take("A")).toMatchObject({ body: Buffer.from(body).toString("base64") });
  f.finish(job.id, "A", "done");
  const inspect = new DatabaseSync(f.path, { readOnly: true });
  try { expect(inspect.prepare("SELECT body FROM jobs WHERE id=?").get(job.id)?.body).toBeNull(); } finally { inspect.close(); }
  f.send("next");
  unlinkSync(f.path + ".key");
  expect(() => f.take("B")).toThrow();
  expect(f.store.inspect(f.id).head).toMatchObject({ state: "queued", attempts: 0 });
  expect(() => f.store.create("more")).toThrow("Missing queue key");
});

it("keeps queue data on this machine and administration outside the client and service APIs", () => {
  for (const suffix of ["", ".key", "-journal", "-wal", "-shm"]) expect(excludedWorkspaceAuthPath("automation-queues.db" + suffix)).toBe(true);
  for (const path of ["/api/automation-queues", "/api/automation-queues/id", "/api/automation-queues/id/resolve"]) {
    for (const method of ["GET", "POST", "DELETE"]) {
      expect(requiredScope(method, path)).toBe("admin");
      expect(serviceAllowed(method, path)).toBe(false);
    }
  }
});

it("counts retry activity separately from completed jobs in rolling reports", () => {
  const f = fixture();
  const a = f.send("one");
  f.advance(2 * 86_400_000);
  f.take("A");
  f.finish(a.id, "A", "retry");
  f.advance(5_000);
  f.take("B");
  f.finish(a.id, "B", "done");
  expect(f.store.report(f.id).counts).toEqual([
    { action: "accepted", last24h: 0, last7d: 1 }, { action: "claimed", last24h: 2, last7d: 2 },
    { action: "done", last24h: 1, last7d: 1 }, { action: "retry", last24h: 1, last7d: 1 },
  ]);
  f.advance(8 * 86_400_000);
  expect(f.store.report(f.id).counts).toEqual([]);
});
