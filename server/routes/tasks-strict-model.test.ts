import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, toWireTask } from "../store.ts";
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

async function serve(store: Store, available = true): Promise<string> {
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
    checkedModelSelection: (raw: unknown) => (available ? { ok: true, selection: raw } : { ok: false, status: 400, error: "that model is not available" }),
    checkedTaskModelSwitch: (_current: unknown, raw: unknown) => ({ ok: true, selection: raw }),
    threadBusy: () => false,
    supportsApprovalMode: () => true,
    sharedWorkspaceFullAccessEnabled: () => false,
    wireTask: (task: unknown) => task,
    publicBot: (bot: unknown) => bot,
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

describe("a conversation created with a strict model", () => {
  it("runs on that model, keeps it out of what the app is sent, and refuses a reuse that names another", async () => {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Strict fixture" }, { seedMessages: false });
    const base = await serve(store);
    const post = (body: object) => fetch(`${base}/api/bots/${bot.id}/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const sendId = randomUUID();
    const made = await post({ select: false, sendId, strictModel: { instanceId: "ollama", model: "qwen3" } });
    expect(made.status).toBe(201);
    const { task } = await made.json() as { task: { threadId: string } };
    expect(store.taskByThread(bot.id, task.threadId)).toMatchObject({ strictModel: { instanceId: "ollama", model: "qwen3" }, modelSelection: { instanceId: "ollama", model: "qwen3" } });
    expect(toWireTask(store.taskByThread(bot.id, task.threadId)!, selection)).not.toHaveProperty("strictModel");

    const again = await post({ select: false, sendId, strictModel: { instanceId: "ollama", model: "qwen3" } });
    expect(again.status).toBe(200);
    const conflict = await post({ select: false, sendId, strictModel: { instanceId: "ollama", model: "llama3" } });
    expect(conflict.status).toBe(409);

    expect((await post({ select: false, strictModel: { instanceId: "ollama" } })).status).toBe(400);
    expect((await post({ select: false, strictModel: "ollama" })).status).toBe(400);
  });

  it("refuses a model that is not available when the conversation is made", async () => {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Strict fixture" }, { seedMessages: false });
    const base = await serve(store, false);
    const made = await fetch(`${base}/api/bots/${bot.id}/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ select: false, strictModel: { instanceId: "ollama", model: "qwen3" } }) });
    expect(made.status).toBe(400);
    expect(store.tasks(bot.id).some((task) => task.strictModel !== undefined)).toBe(false);
  });

  it("cannot have its model changed until the binding is cleared", async () => {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Strict fixture" }, { seedMessages: false });
    const base = await serve(store);
    const made = await fetch(`${base}/api/bots/${bot.id}/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ select: false, strictModel: { instanceId: "ollama", model: "qwen3" } }) });
    const { task } = await made.json() as { task: { threadId: string } };
    const patch = (body: object) => fetch(`${base}/api/bots/${bot.id}/tasks/${task.threadId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    expect((await patch({ modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(409);
    expect((await patch({ strictModel: { instanceId: "ollama", model: "llama3" } })).status).toBe(400);
    expect(store.taskByThread(bot.id, task.threadId)?.strictModel).toEqual({ instanceId: "ollama", model: "qwen3" });

    const cleared = await patch({ strictModel: null, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
    expect(cleared.status, JSON.stringify(await cleared.clone().json().catch(() => ({})))).toBe(200);
    expect(store.taskByThread(bot.id, task.threadId)?.strictModel).toBeUndefined();
  });
});
