import { mkdtempSync, readFileSync, rmSync, statSync, copyFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createWorkflowStore, type WorkflowStore } from "./store.ts";

const scope = { tenant: "workspace", actor: "a", audience: { kind: "private", personKey: "a" } } as const;
const room = { ...scope, audience: { kind: "room", groupId: "room" } } as const;
const routine = { kind: "routine", routineId: "daily" } as const;
const options = { owner: "a", botId: "bot" };
let dir: string;
let path: string;
let store: WorkflowStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "workflows-"));
  path = join(dir, "workflows.sqlite");
  store = createWorkflowStore(path);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it("opens an empty schema twice without binding legacy jobs, and refuses a future schema", () => {
  expect(store.find(scope, routine)).toBeUndefined();
  // Windows exposes only the read-only attribute through Node's file mode, not the access control list.
  const permissionMask = process.platform === "win32" ? 0o600 : 0o777;
  expect(statSync(path).mode & permissionMask).toBe(0o600);
  store.close();
  store = createWorkflowStore(path);
  expect(store.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 16 });
  store.close();
  const future = new DatabaseSync(path);
  future.exec("PRAGMA user_version = 17");
  future.close();
  expect(() => createWorkflowStore(path).bind(scope, routine, options)).toThrow(/schema/i);
});

it("binds one definition across runs and work revisions, preserving exact message identity", () => {
  const bound = store.bind(scope, { ...routine, runId: "one" }, options);
  expect(bound.origin).toEqual(routine);
  expect(store.bind(scope, { ...routine, runId: "two" }, options)).toEqual(bound);
  const work = { kind: "work", groupId: "room", threadId: "t" } as const;
  expect(store.bind(room, work, options)).toEqual(store.bind(room, { ...work, deliveryAt: 20 }, options));
  const message = { kind: "message", botId: "bot", threadId: "t", messageId: "m" } as const;
  const chat = store.bind(scope, message, options);
  expect(store.find(scope, { ...message, messageId: "n" })).toBeUndefined();
  expect(store.lookupOrigin("workspace", chat.id)).toEqual(message);
  expect(store.lookupOrigin("other", chat.id)).toBeUndefined();
  expect(store.db.prepare("SELECT count(*) n FROM workflow_revisions").get()).toEqual({ n: 3 });
});

it("scopes private records to the owner and prunes only the affected source or tenant", () => {
  const { id } = store.bind(scope, routine, options);
  const other = { ...scope, tenant: "other" };
  const alien = store.bind(other, routine, options);
  const shared = store.bind(room, routine, options);
  expect(store.get(other, id)).toBeUndefined();
  expect(store.get(room, id)).toBeUndefined();
  expect(store.get({ ...scope, actor: "admin" }, id)).toBeUndefined();
  expect(store.get({ ...room, actor: "b" }, shared.id)).toEqual(shared);
  store.forget(scope.tenant, { personKey: "a" });
  expect(store.get(scope, id)).toBeUndefined();
  expect(store.get(room, shared.id)?.owner).toBeNull();
  store.forget(scope.tenant, { botId: "bot" });
  expect(store.get(room, shared.id)).toBeUndefined();
  expect(store.get(other, alien.id)).toEqual(alien);
});

it("deduplicates commands within a tenant and actor, rejects mismatches, and rolls back exceptions", () => {
  const opts = { ...options, requestId: "bind" };
  const bound = store.bind(scope, routine, opts);
  expect(store.bind(scope, routine, opts)).toEqual(bound);
  expect(() => store.bind(scope, { ...routine, routineId: "other" }, opts)).toThrow(expect.objectContaining({ status: 409 }));
  const command = { expectedRevision: 1, requestId: "write", input: { text: "private-marker", count: 1 } };
  const run = () => store.command(scope, bound.id, "save", command, () => "receipt");
  expect(() => store.command(scope, bound.id, "save", command, () => { throw Error("crash"); })).toThrow("crash");
  expect(run()).toBe("receipt");
  expect(store.command(scope, bound.id, "save", { ...command, input: { count: 1, text: "private-marker" } }, () => "second")).toBe("receipt");
  expect(() => store.command(scope, bound.id, "other", command, () => "second")).toThrow(expect.objectContaining({ status: 409 }));
  expect(() => store.command(scope, bound.id, "save", { ...command, requestId: "stale", expectedRevision: 2 }, () => "second"))
    .toThrow(expect.objectContaining({ status: 409 }));
  expect(readFileSync(path).includes("private-marker")).toBe(false);
});

it("leaves an uncertain external effect pending after a crash until the owner reconciles the receipt", () => {
  const binding = store.bind(scope, routine, options);
  const args = [scope, binding.id, "apply", { expectedRevision: 1, requestId: "apply", input: { digest: "v1" } }] as const;
  expect(store.beginEffect(...args)).toEqual({ status: "new" });
  store.close();
  store = createWorkflowStore(path);
  expect(store.beginEffect(...args)).toEqual({ status: "pending" });
  store.completeEffect(...args, "verified");
  store.close();
  store = createWorkflowStore(path);
  expect(store.beginEffect(...args)).toEqual({ status: "complete", resultRef: "verified" });
  expect(() => store.completeEffect(...args, "another")).toThrow(expect.objectContaining({ status: 409 }));
});

it("restores a closed backup and never fabricates a binding when storage is missing", () => {
  const binding = store.bind(scope, routine, options);
  store.close();
  copyFileSync(path, path + ".bak");
  unlinkSync(path);
  store = createWorkflowStore(path);
  expect(store.get(scope, binding.id)).toBeUndefined();
  store.close();
  copyFileSync(path + ".bak", path);
  store = createWorkflowStore(path);
  expect(store.get(scope, binding.id)).toEqual(binding);
});

it("upgrades an existing outcomes database without disturbing workflow references", () => {
  const binding = store.bind(scope, routine, options);
  store.db.exec("DROP TABLE workflow_campaign_requests; DROP TABLE workflow_campaigns; DROP TABLE workflow_batch_items; DROP TABLE workflow_batches; DROP TABLE workflow_model_reports; DROP TABLE workflow_review_runs; DROP TABLE workflow_review_policy; DROP TABLE workflow_finding_key; DROP TABLE workflow_findings; DROP TABLE workflow_snoozes; DROP TABLE workflow_reminders; DROP TABLE workflow_source_uses; DROP TABLE workflow_authorities; DROP TABLE workflow_example_requests; DROP TABLE workflow_examples; DROP TABLE workflow_setups; DROP INDEX workflows_by_thread; DROP TABLE workflow_uses; DROP TABLE workflow_comparisons; DROP TABLE workflow_rules; DROP TABLE workflow_lessons; PRAGMA user_version = 1");
  store.close();
  expect(store.requireBinding(scope, binding.id)).toEqual(binding);
  expect(store.db.prepare("SELECT count(*) n FROM workflow_lessons").get()).toEqual({ n: 0 });
});
