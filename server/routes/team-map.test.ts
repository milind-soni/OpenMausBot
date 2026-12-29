import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { LiveHandoffEdge } from "../coordinator.ts";
import { json, readBody } from "../harness/http.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import { dispatchRoutes } from "./table.ts";
import { createTeamMapRoutes, type TeamMapRouteDeps } from "./team-map.ts";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serveTeamMap(deps: TeamMapRouteDeps): Promise<{ base: string; fellThrough: () => number }> {
  let passes = 0;
  const routes = [createTeamMapRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await dispatchRoutes(routes, {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth: { kind: "loopback", scopes: ["admin", "client"] }, json, readBody,
    });
    if (!handled) {
      passes += 1;
      json(res, 404, { error: "passed" });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, fellThrough: () => passes };
}

describe("GET /api/team-map", () => {
  it("passes on other paths and non-GET methods", async () => {
    const { base, fellThrough } = await serveTeamMap({
      store: { bots: [], groups: [] },
      visibleFor: () => ({ bot: () => true, group: () => true }),
      lastRowAt: () => undefined,
      liveEdges: () => [],
    });

    const post = await fetch(`${base}/api/team-map`, { method: "POST" });
    const other = await fetch(`${base}/api/bots`);
    expect(post.status).toBe(404);
    expect(other.status).toBe(404);
    expect(fellThrough()).toBe(2);
  });

  it("projects visible 2-member DM collaborations sorted by lastRowAt with createdAt fallback", async () => {
    const bots = [
      { id: "a", hidden: false },
      { id: "b", hidden: false },
      { id: "c", hidden: false },
      { id: "hidden-bot", hidden: true },
      { id: "secret-bot", hidden: false },
    ] as unknown as BotRecord[];
    const groups = [
      { id: "dm-older", threadId: "t-older", dm: true, memberIds: ["a", "b"], createdAt: 100 },
      { id: "dm-newer", threadId: "t-newer", dm: true, memberIds: ["a", "c"], createdAt: 50 },
      { id: "room", threadId: "t-room", dm: false, memberIds: ["a", "b"], createdAt: 999 },
      { id: "dm-three", threadId: "t-3", dm: true, memberIds: ["a", "b", "c"], createdAt: 999 },
      { id: "dm-hidden", threadId: "t-hid", dm: true, memberIds: ["a", "hidden-bot"], createdAt: 999 },
      { id: "dm-restricted", threadId: "t-sec", dm: true, memberIds: ["a", "secret-bot"], createdAt: 999 },
    ] as unknown as GroupRecord[];
    const lastRows: Record<string, number> = { "t-newer": 500 };

    const { base } = await serveTeamMap({
      store: { bots, groups },
      visibleFor: () => ({ bot: (id) => id !== "secret-bot", group: () => true }),
      lastRowAt: (threadId) => lastRows[threadId],
      liveEdges: () => [],
    });

    const res = await fetch(`${base}/api/team-map`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      collaborations: [
        { groupId: "dm-newer", botIds: ["a", "c"], lastAt: 500 },
        { groupId: "dm-older", botIds: ["a", "b"], lastAt: 100 },
      ],
      queued: [],
      running: [],
    });
  });

  it("partitions queued and running handoff edges filtered by bot and group visibility", async () => {
    const bots = [
      { id: "lead", hidden: false },
      { id: "dev", hidden: false },
      { id: "hidden-bot", hidden: true },
      { id: "secret-bot", hidden: false },
    ] as unknown as BotRecord[];
    const edges: LiveHandoffEdge[] = [
      { sourceBotId: "lead", targetBotId: "dev", state: "running", threadId: "w-direct" },
      { sourceBotId: "lead", targetBotId: "dev", state: "queued", threadId: "w-room-ok", groupId: "room-ok" },
      { sourceBotId: "lead", targetBotId: "dev", state: "running", threadId: "w-room-secret", groupId: "room-secret" },
      { sourceBotId: "lead", targetBotId: "hidden-bot", state: "queued", threadId: "w-hid" },
      { sourceBotId: "secret-bot", targetBotId: "dev", state: "running", threadId: "w-sec" },
    ];

    const { base } = await serveTeamMap({
      store: { bots, groups: [] },
      visibleFor: () => ({ bot: (id) => id !== "secret-bot", group: (id) => id === "room-ok" }),
      lastRowAt: () => undefined,
      liveEdges: () => edges,
    });

    const res = await fetch(`${base}/api/team-map`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      collaborations: [],
      queued: [{ sourceBotId: "lead", targetBotId: "dev", threadId: "w-room-ok", groupId: "room-ok" }],
      running: [{ sourceBotId: "lead", targetBotId: "dev", threadId: "w-direct" }],
    });
  });
});
