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

async function serve(store: Store, mainThreadId?: string): Promise<string> {
  const deps = {
    store,
    cloudHome: false,
    desktopManaged: true,
    hostedWorkspace: false,
    hostedFullAccessRefusal: "Forbidden",
    hostedModels: null,
    cloudThreadRefusal: () => null,
    cloudOwnerSession: () => true,
    ...(mainThreadId ? { mainThreadId: () => mainThreadId } : {}),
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

describe("PATCH /api/bots/:id/tasks/:threadId projectId on the main thread", () => {
  it("refuses moving the bot's main thread into a folder, allows ungrouping it, and allows moving other threads", async () => {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Folder guard" }, { seedMessages: false });
    const folder = store.createProject(bot.id, "Clients")!;
    const mainId = bot.threadId;
    const other = store.createTask(bot.id, "Other", false)!;
    const base = await serve(store, mainId);

    const refused = await fetch(`${base}/api/bots/${bot.id}/tasks/${mainId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: folder.id }),
    });
    expect(refused.status).toBe(400);
    expect(store.taskByThread(bot.id, mainId)?.projectId).toBeUndefined();

    // A legacy main thread already holding projectId can still be ungrouped with null.
    store.patchTask(bot.id, mainId, { projectId: folder.id });
    const ungrouped = await fetch(`${base}/api/bots/${bot.id}/tasks/${mainId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: null }),
    });
    expect(ungrouped.status).toBe(200);
    expect(store.taskByThread(bot.id, mainId)?.projectId).toBeUndefined();

    const moved = await fetch(`${base}/api/bots/${bot.id}/tasks/${other.threadId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: folder.id }),
    });
    expect(moved.status).toBe(200);
    expect(store.taskByThread(bot.id, other.threadId)?.projectId).toBe(folder.id);
  });
});
