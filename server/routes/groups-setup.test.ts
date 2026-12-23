import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import * as mdb from "../message-db.ts";
import { flushLaterSaves } from "../save-batch.ts";
import { Store } from "../store.ts";
import { createGroupRoutes } from "./groups.ts";
import { dispatchRoutes } from "./table.ts";

const FOLDER = resolve(tmpdir());

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const servers: Server[] = [];

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serveGroups(store: Store): Promise<string> {
  const routes = [createGroupRoutes({
    store,
    cloudHome: false,
    visibleFor: () => ({ everything: true, bot: () => true, group: () => true, sections: (s: readonly string[]) => s } as never),
    actorKey: () => "owner",
    threadStarters: { set: () => {} },
    createChannel: () => { throw new Error("unused"); },
    publicGroupState: (group) => group as never,
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await dispatchRoutes(routes, {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth: { kind: "loopback", scopes: ["admin", "client"] }, json, readBody,
    });
    if (!handled) json(res, 404, { error: "not found" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function patchSetup(base: string, groupId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/api/groups/${groupId}/setup`, {
    method: "PATCH",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

describe("PATCH /api/groups/:id/setup", () => {
  it("rejects setup on a talked-in unsettled room and allows idempotent repeat on a settled room without hydrating transcripts", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const unsettled = store.createGroup("Unsettled", [bot.id]);
    const settled = store.createGroup("Settled", [bot.id], false, undefined, { completed: true });
    store.appendMessage(unsettled.threadId, { role: "user", kind: "text", text: "First room message" });
    store.appendMessage(settled.threadId, { role: "user", kind: "text", text: "Settled room message" });
    flushLaterSaves();

    const cold = new Store(selection);
    const read = vi.spyOn(mdb, "readThread");
    try {
      const base = await serveGroups(cold);

      const refused = await patchSetup(base, unsettled.id, { action: "skip" });
      expect(refused.status).toBe(409);

      const repeated = await patchSetup(base, settled.id, {
        action: "complete",
        bulletin: "",
        defaultResponder: { kind: "auto" },
      });
      expect(repeated.status).toBe(200);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it("completes and skips empty rooms", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const toComplete = store.createGroup("Complete Me", [bot.id]);
    const toSkip = store.createGroup("Skip Me", [bot.id]);
    const base = await serveGroups(store);

    const completed = await patchSetup(base, toComplete.id, {
      action: "complete",
      bulletin: "Daily sync",
      defaultResponder: { kind: "member", botId: bot.id },
    });
    expect(completed.status).toBe(200);
    expect(store.group(toComplete.id)?.setupCompletedAt).toEqual(expect.any(Number));

    const skipped = await patchSetup(base, toSkip.id, { action: "skip" });
    expect(skipped.status).toBe(200);
    expect(store.group(toSkip.id)?.setupSkippedAt).toEqual(expect.any(Number));
  });

  it("lets a paired phone skip setup or finish it with a folder that exists", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const room = store.createGroup("Desk", [bot.id]);
    const base = await serveGroups(store);
    const phone = { "x-openmausbot-companion": "1" };
    const finish = { action: "complete", bulletin: "", defaultResponder: { kind: "auto" } };

    expect((await patchSetup(base, room.id, { ...finish, cwd: "/no/such/folder" }, phone)).status).toBe(400);
    expect(store.group(room.id)?.cwd).toBeUndefined();
    expect((await patchSetup(base, room.id, { ...finish, cwd: FOLDER }, phone)).status).toBe(200);
    expect(store.group(room.id)?.cwd).toBe(FOLDER);
    expect((await patchSetup(base, room.id, { action: "skip" }, phone)).status).toBe(200);
  });
});
