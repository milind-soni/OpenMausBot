import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import { createChannelRoutes, type ChannelRouteDeps } from "./channels.ts";
import { dispatchRoutes } from "./table.ts";

const selection: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
});

async function serve(store: Store): Promise<string> {
  const routes = [createChannelRoutes({
    store,
    routines: () => null,
    broadcast: () => {},
    messageSender: () => undefined,
    cloudThreadRefusal: () => null,
  } as unknown as ChannelRouteDeps)];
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

function patch(base: string, roomId: string, threadId: string, body: unknown) {
  return fetch(`${base}/api/groups/${roomId}/tasks/${threadId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("PATCH /api/groups/:id/tasks/:threadId pinnedMessageId", () => {
  it("pins and clears a message on the thread named, not the room's open thread", async () => {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Muse" });
    const room = store.createGroup("Launch", [bot.id]);
    const active = room.threadId;
    const activeMessage = store.appendMessage(active, { role: "bot", kind: "text", text: "Launch on Friday." });
    const background = store.createGroupTask(room.id, "Research", false)!;
    const backgroundMessage = store.appendMessage(background.threadId, { role: "bot", kind: "text", text: "Pricing note." });
    const base = await serve(store);

    const pinActive = await patch(base, room.id, active, { pinnedMessageId: activeMessage.id });
    expect(pinActive.status).toBe(200);
    expect(await pinActive.json()).toMatchObject({ task: { threadId: active, pinnedMessageId: activeMessage.id } });
    expect(store.group(room.id)?.pinnedMessageId).toBe(activeMessage.id);

    const pinBackground = await patch(base, room.id, background.threadId, { pinnedMessageId: backgroundMessage.id });
    expect(pinBackground.status).toBe(200);
    expect(await pinBackground.json()).toMatchObject({ task: { threadId: background.threadId, pinnedMessageId: backgroundMessage.id } });
    expect(store.group(room.id)).toMatchObject({ threadId: active, pinnedMessageId: activeMessage.id });
    expect(store.groupTaskByThread(room.id, background.threadId)?.pinnedMessageId).toBe(backgroundMessage.id);

    for (const empty of [null, ""]) {
      const clear = await patch(base, room.id, active, { pinnedMessageId: empty });
      expect(clear.status).toBe(200);
      expect(await clear.json()).toMatchObject({ task: { threadId: active } });
      expect(store.groupTaskByThread(room.id, active)?.pinnedMessageId).toBeUndefined();
      expect(store.group(room.id)?.pinnedMessageId).toBeUndefined();
    }
    expect(store.groupTaskByThread(room.id, background.threadId)?.pinnedMessageId).toBe(backgroundMessage.id);
  });

  it("rejects a message that is not in the thread named", async () => {
    const store = new Store(() => selection);
    const bot = store.createBot({ name: "Muse" });
    const room = store.createGroup("Launch", [bot.id]);
    const other = store.createGroupTask(room.id, "Research", false)!;
    const otherMessage = store.appendMessage(other.threadId, { role: "bot", kind: "text", text: "Elsewhere." });
    const base = await serve(store);

    for (const pinnedMessageId of [otherMessage.id, "missing-message", 42]) {
      const response = await patch(base, room.id, room.threadId, { pinnedMessageId });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "pinnedMessageId must belong to this thread" });
    }
    expect(store.group(room.id)?.pinnedMessageId).toBeUndefined();
    expect(store.groupTaskByThread(room.id, room.threadId)?.pinnedMessageId).toBeUndefined();
  });
});
