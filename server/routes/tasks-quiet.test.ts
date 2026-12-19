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
  expect((await post({})).status).toBe(400);
  const reply = await post({ replacementModelSelection: { ...selection, model: "available" } });
  expect(await reply.json()).toMatchObject({ replacementApplied: true });
  expect(store.bot(bot.id)?.modelSelection).toEqual(selection);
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
  const prepared = await post({ sendId, prepare: true, select: false });
  expect(prepared.status).toBe(201);
  const { prepared: threadId } = await prepared.json() as { prepared: string };
  valid = false;
  const refused = await post({ sendId });
  expect(refused.status).toBe(400);
  expect(waiting.has(threadId)).toBe(true);
  expect(store.bot(bot.id)?.threadId).toBe(bot.threadId);
  expect((await post({ sendId, replacementModelSelection: selection })).status).toBe(409);
  expect((await post({ sendId, replacementModelSelection: selection })).status).toBe(409);
  valid = true;
  expect((await post({ sendId })).status).toBe(200);
  valid = false;
  expect((await post({ sendId })).status).toBe(200);
});
