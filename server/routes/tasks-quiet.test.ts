import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import { dispatchRoutes } from "./table.ts";
import { createTaskRoutes, type TaskRouteDeps } from "./tasks.ts";

const selection: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
});

async function serve(store: Store, overrides: Partial<TaskRouteDeps> = {}): Promise<string> {
  const deps = {
    store,
    cloudHome: false,
    desktopManaged: true,
    hostedWorkspace: false,
    hostedFullAccessRefusal: "Forbidden",
    hostedModels: null,
    cloudThreadRefusal: () => null,
    cloudOwnerSession: () => true,
    phoneSecretSubmissions: { hasBot: () => false, hasThread: () => false },
    threadStarters: new Map(),
    actorKey: () => "owner",
    newThreadStart: () => ({}),
    checkedModelSelection: () => ({ ok: true }),
    sharedWorkspaceFullAccessEnabled: () => false,
    wireTask: (task: unknown) => task,
    publicBot: (bot: unknown) => bot,
    ...overrides,
  } as unknown as TaskRouteDeps;
  const routes = [createTaskRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
    try {
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { error: "no such route" });
    } catch (error) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("POST /api/bots/:id/tasks quiet", () => {
  it("makes Show and tell's conversation quiet, and takes nothing but true", async () => {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Quiet fixture" }, { seedMessages: false });
    const base = await serve(store);
    const post = (body: object) => fetch(`${base}/api/bots/${bot.id}/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const made = await post({ select: false, quiet: true, title: "Show and tell" });
    expect(made.status).toBe(201);
    const { task } = await made.json() as { task: { threadId: string } };
    expect(store.taskByThread(bot.id, task.threadId)).toMatchObject({ quiet: true, title: "Show and tell" });

    const plain = await post({ select: false });
    const other = (await plain.json() as { task: { threadId: string } }).task;
    expect(store.taskByThread(bot.id, other.threadId)?.quiet).toBeUndefined();

    expect((await post({ select: false, quiet: false })).status).toBe(400);
  });
});

it("validates the inherited model and acknowledges a thread-only replacement", async () => {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "Inherited fixture" }, { seedMessages: false });
  const base = await serve(store, {
    checkedModelSelection: raw => (raw as ModelSelection).model === "available"
      ? { ok: true, selection: raw as ModelSelection } : { ok: false, status: 400, error: "Invalid default" },
  });
  const post = (body: object) => fetch(`${base}/api/bots/${bot.id}/tasks`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  expect((await post({ requireSavedModel: true })).status).toBe(400);
  const reply = await post({ replacementModelSelection: { ...selection, model: "available" } });
  expect(await reply.json()).toMatchObject({ replacementApplied: true });
  expect(store.bot(bot.id)?.modelSelection).toEqual(selection);
});

it("allows task creation when a legacy bot has no inherited model selection", async () => {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "Model-less legacy fixture" }, { seedMessages: false });
  (bot as { modelSelection?: ModelSelection }).modelSelection = { instanceId: "", model: "" };
  const base = await serve(store, {
    checkedModelSelection: () => ({ ok: false, status: 400, error: "No saved model selection" }),
  });
  const response = await fetch(`${base}/api/bots/${bot.id}/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requireSavedModel: true }) });

  expect(response.status).toBe(201);
});

it("rejects a partial inherited selection that would lose its variant", async () => {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "Partial selection fixture" }, { seedMessages: false });
  const partial = { instanceId: "claude", variant: "high" } as ModelSelection;
  const before = store.tasks(bot.id).length;
  const base = await serve(store, {
    newThreadStart: () => ({ modelSelection: partial }),
    checkedModelSelection: (raw) => (raw as ModelSelection).model
      ? { ok: true, selection: raw as ModelSelection }
      : { ok: false, status: 400, error: "modelSelection.model is required" },
  });
  const response = await fetch(`${base}/api/bots/${bot.id}/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requireSavedModel: true }) });

  expect(response.status).toBe(400);
  expect(store.tasks(bot.id)).toHaveLength(before);
});

it("revalidates a prepared task before landing but leaves ordinary retries alone", async () => {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "Prepared fixture" }, { seedMessages: false });
  const saved = { ...selection, model: "other" };
  const waiting = new Set<string>();
  let valid = true;
  const base = await serve(store, {
    newThreadStart: () => ({ modelSelection: saved }),
    checkedModelSelection: (raw) => valid || (raw as ModelSelection).model === selection.model
      ? { ok: true, selection: raw as ModelSelection } : { ok: false, status: 400, error: "Saved choice is no longer valid" },
    prepared: { allowed: () => true, threads: {
      add: (_, id) => { waiting.add(id); },
      land: (id) => waiting.delete(id),
      has: (id) => waiting.has(id),
      discard: (_, id) => waiting.delete(id),
    } },
  });
  const post = (body: object) => fetch(`${base}/api/bots/${bot.id}/tasks`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const sendId = "prepared-variant";
  const prepared = await post({ sendId, prepare: true, select: false, requireSavedModel: true });
  expect(prepared.status).toBe(201);
  const { prepared: threadId } = await prepared.json() as { prepared: string };
  valid = false;
  const originalThread = bot.threadId;
  const refused = await post({ sendId, requireSavedModel: true });
  expect(refused.status).toBe(400);
  expect(waiting.has(threadId)).toBe(true);
  expect(store.bot(bot.id)?.threadId).toBe(originalThread);
  expect((await post({ sendId, replacementModelSelection: selection })).status).toBe(409);
  expect((await post({ sendId, replacementModelSelection: selection })).status).toBe(409);
  valid = true;
  const landed = await post({ sendId, requireSavedModel: true });
  expect(landed.status).toBe(200);
  expect(await landed.json()).not.toHaveProperty("replacementApplied");
  expect(store.bot(bot.id)?.threadId).toBe(threadId);
  valid = false;
  expect((await post({ sendId, requireSavedModel: true })).status).toBe(200);
});

it("replays the creation-time replacement acknowledgment without changing the task or active thread", async () => {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "Retry fixture" }, { seedMessages: false });
  const stale = { ...selection, variant: "removed" };
  const replacement = { ...selection, variant: "high" };
  let valid = false;
  const base = await serve(store, {
    newThreadStart: () => ({ modelSelection: stale }),
    checkedModelSelection: (raw) => valid || (raw as ModelSelection).variant === "high"
      ? { ok: true, selection: raw as ModelSelection } : { ok: false, status: 400, error: "Saved choice is no longer valid" },
  });
  const post = (body: object) => fetch(`${base}/api/bots/${bot.id}/tasks`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const body = { sendId: "replacement-retry", replacementModelSelection: replacement };
  const created = await post(body);
  expect(created.status).toBe(201);
  const original = store.tasks(bot.id).find((task) => task.creationKey)!;
  expect(store.taskByThread(bot.id, original.threadId)?.modelSelection).toEqual(replacement);

  const other = store.createTask(bot.id, "Intervening thread")!;
  store.patchTask(bot.id, original.threadId, { modelSelection: { ...selection, model: "intervening" } });
  const taskBeforeRetry = structuredClone(store.taskByThread(bot.id, original.threadId));
  const activeBeforeRetry = store.bot(bot.id)!.threadId;
  valid = true;

  const restarted = new Store(() => selection);
  expect(restarted.taskByThread(bot.id, original.threadId)?.replacementApplied).toEqual(replacement);
  const retryBase = await serve(restarted, {
    newThreadStart: () => ({ modelSelection: stale }),
    checkedModelSelection: (raw) => ({ ok: true, selection: raw as ModelSelection }),
  });
  const retried = await fetch(`${retryBase}/api/bots/${bot.id}/tasks`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  expect(retried.status).toBe(200);
  expect(await retried.json()).toMatchObject({ replacementApplied: true, task: { threadId: original.threadId } });
  const changed = await fetch(`${retryBase}/api/bots/${bot.id}/tasks`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, replacementModelSelection: { ...replacement, variant: "low" } }),
  });
  expect(changed.status).toBe(200);
  expect(await changed.json()).not.toHaveProperty("replacementApplied");
  expect(restarted.taskByThread(bot.id, original.threadId)).toEqual(taskBeforeRetry);
  expect(restarted.bot(bot.id)!.threadId).toBe(activeBeforeRetry);
  expect(restarted.bot(bot.id)!.threadId).toBe(other.threadId);
  expect(restarted.bot(bot.id)!.modelSelection).toEqual(selection);
});

it("does not mark an ordinary idempotent creation retry as a replacement", async () => {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "Ordinary retry fixture" }, { seedMessages: false });
  const base = await serve(store);
  const post = (body: object) => fetch(`${base}/api/bots/${bot.id}/tasks`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const created = await post({ sendId: "ordinary-retry-01" });
  expect(created.status).toBe(201);
  const retried = await post({ sendId: "ordinary-retry-01" });
  expect(retried.status).toBe(200);
  expect(await retried.json()).not.toHaveProperty("replacementApplied");
});

describe("a saved model for new threads that can no longer run", () => {
  const stale: ModelSelection = { ...selection, model: "removed" };
  const other: ModelSelection = { ...selection, model: "other" };

  async function fixture() {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Stale fixture" }, { seedMessages: false });
    const invalid = new Set(["removed", "unknown"]);
    const waiting = new Set<string>();
    const base = await serve(store, {
      newThreadStart: () => ({ modelSelection: stale, approvalMode: "ask" }),
      checkedModelSelection: (raw) => invalid.has((raw as ModelSelection).model)
        ? { ok: false, status: 400, error: `${(raw as ModelSelection).model} cannot run` } : { ok: true, selection: raw as ModelSelection },
      prepared: { allowed: () => true, threads: {
        add: (_, id) => { waiting.add(id); },
        land: (id) => waiting.delete(id),
        has: (id) => waiting.has(id),
        discard: (_, id) => waiting.delete(id),
      } },
    });
    const post = async (body: object) => {
      const response = await fetch(`${base}/api/bots/${bot.id}/tasks`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as { error?: string; prepared?: string; replacementApplied?: true; task?: { threadId: string } } };
    };
    return { store, bot, invalid, waiting, post, count: () => store.tasks(bot.id).length };
  }

  it.each([{}, { requireSavedModel: false }])("falls back to the bot's model for a caller that sends %j", async (field) => {
    const { store, bot, post } = await fixture();
    const made = await post({ select: false, ...field });
    expect(made.status).toBe(201);
    expect(made.body).not.toHaveProperty("replacementApplied");
    const task = store.taskByThread(bot.id, made.body.task!.threadId)!;
    expect(task.modelSelection).toBeUndefined();
    expect(task.approvalMode).not.toBe("ask");
  });

  it("falls back to the bot's model without judging that one either", async () => {
    const { invalid, post } = await fixture();
    invalid.add(selection.model);
    expect((await post({ select: false })).status).toBe(201);
    expect((await post({ select: false, requireSavedModel: true })).status).toBe(400);
  });

  it("refuses a caller that requires it, making nothing, both ahead and at the send", async () => {
    const { waiting, post, count } = await fixture();
    const before = count();
    const sendId = "strict-prepared-01";
    expect(await post({ sendId, requireSavedModel: true, select: false, prepare: true })).toMatchObject({ status: 400, body: { error: "removed cannot run" } });
    expect(waiting.size).toBe(0);
    expect(await post({ sendId, requireSavedModel: true })).toMatchObject({ status: 400, body: { error: "removed cannot run" } });
    expect(count()).toBe(before);
  });

  it("makes the conversation once when a refused send is retried with a replacement", async () => {
    const { store, bot, post, count } = await fixture();
    const before = count();
    const sendId = "strict-retry-001";
    expect((await post({ sendId, requireSavedModel: true })).status).toBe(400);
    const retry = { sendId, requireSavedModel: true, replacementModelSelection: other };
    const made = await post(retry);
    expect(made).toMatchObject({ status: 201, body: { replacementApplied: true } });
    expect(store.taskByThread(bot.id, made.body.task!.threadId)?.modelSelection).toEqual(other);
    expect(await post(retry)).toMatchObject({ status: 200, body: { replacementApplied: true, task: { threadId: made.body.task!.threadId } } });
    expect(count()).toBe(before + 1);
  });

  it.each([{}, { requireSavedModel: false }, { requireSavedModel: true }])("refuses a replacement that cannot run either, instead of falling back (%j)", async (field) => {
    const { post, count } = await fixture();
    const before = count();
    expect(await post({ ...field, replacementModelSelection: { ...selection, model: "unknown" } })).toMatchObject({ status: 400, body: { error: "unknown cannot run" } });
    expect(count()).toBe(before);
  });

  it("makes a conversation ahead on the bot's model, and sends into it, for a caller that does not require it", async () => {
    const { store, bot, waiting, post } = await fixture();
    const sendId = "legacy-prepared-1";
    const ahead = await post({ sendId, select: false, prepare: true });
    expect(ahead.status).toBe(201);
    expect(waiting.has(ahead.body.prepared!)).toBe(true);
    expect(store.taskByThread(bot.id, ahead.body.prepared!)?.modelSelection).toBeUndefined();
    expect(await post({ sendId })).toMatchObject({ status: 200, body: { task: { threadId: ahead.body.prepared } } });
  });

  it("sends into a conversation made ahead before its model stopped running, unless the caller requires it", async () => {
    const { store, bot, invalid, waiting, post } = await fixture();
    invalid.delete("removed");
    const sendId = "legacy-landing-01";
    const ahead = await post({ sendId, select: false, prepare: true });
    expect(store.taskByThread(bot.id, ahead.body.prepared!)?.modelSelection).toEqual(stale);
    invalid.add("removed");
    expect((await post({ sendId, requireSavedModel: true })).status).toBe(400);
    expect(waiting.has(ahead.body.prepared!)).toBe(true);
    expect(await post({ sendId })).toMatchObject({ status: 200, body: { task: { threadId: ahead.body.prepared } } });
  });

  it("takes only a boolean", async () => {
    const { post, count } = await fixture();
    const before = count();
    expect(await post({ requireSavedModel: "yes" })).toMatchObject({ status: 400, body: { error: "requireSavedModel must be a boolean" } });
    expect(count()).toBe(before);
  });
});
