import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createBackgroundWorkWakeHost, stableThreadWorkQueueId } from "../host/background-work-wake.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { RoutineManager } from "../routines.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createBackgroundWorkRoutes, type ActiveTurnAuth } from "./background-work.ts";
import { dispatchRoutes } from "./table.ts";

const dirs: string[] = [];
const servers: Server[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-bg-route-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});

async function startFixture(options: {
  auth?: RequestAuth;
  turnAuth?: (header: string | string[] | undefined) => ActiveTurnAuth | null;
  targetAlive?: (botId: string, threadId: string) => boolean;
  now?: () => number;
  enqueue?: (input: Parameters<RoutineManager["enqueueWebhook"]>[0]) => { id: string };
} = {}) {
  const dataDir = tempDir();
  const started: Array<{ botId: string; threadId: string; prompt: string; runId: string }> = [];
  const routines = new RoutineManager({
    file: join(dataDir, "routines.json"),
    now: options.now,
    botState: () => "ready",
    threadState: () => "ready",
    createTask: () => { throw new Error("unexpected createTask"); },
    startTurn: async (botId, threadId, prompt, _runOn, _trigger, _err, runId) => {
      started.push({ botId, threadId, prompt, runId });
    },
  });

  const host = createBackgroundWorkWakeHost({
    dataDir,
    now: options.now,
    isTurnActive: (turn) => turn.generation === "gen-live",
    targetAlive: options.targetAlive ?? ((botId, threadId) => botId === "bot-1" && threadId === "thread-1"),
    enqueue: options.enqueue ?? ((input) => routines.enqueueWebhook(input)),
  });

  const routes = [createBackgroundWorkRoutes({
    host,
    now: options.now,
    resolveActiveTurn: options.turnAuth ?? ((header) => header === "Bearer turn-cap"
      ? { turn: { botId: "bot-1", threadId: "thread-1", generation: "gen-live" } }
      : null),
  })];

  const requestAuth: RequestAuth = options.auth ?? { kind: "loopback", scopes: ["client"], trust: "service" };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void dispatchRoutes(routes, {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth: requestAuth, json, readBody,
    }).then((handled) => {
      if (!handled) json(res, 404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const post = async (path: string, body: unknown, token?: string) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };

  return { dataDir, routines, host, started, baseUrl, post };
}

describe("createBackgroundWorkRoutes", () => {
  it("registers with live capability, rejects caller-chosen targets, and dispatches to the stored thread", async () => {
    const f = await startFixture();

    expect((await f.post("/api/internal/background-work/register", { source: "deepseek", label: "album" })).status).toBe(401);
    expect((await f.post("/api/internal/background-work/register", { source: "deepseek", label: "album" }, "bad-cap")).status).toBe(401);

    // Reject unknown fields like caller-selected botId or threadId.
    const spoofed = await f.post("/api/internal/background-work/register", {
      source: "deepseek", label: "album", botId: "other-bot", threadId: "other-thread",
    }, "turn-cap");
    expect(spoofed.status).toBe(400);

    const reg = await f.post("/api/internal/background-work/register", {
      source: "deepseek", label: "album", ttlMs: 60_000,
    }, "turn-cap");
    expect(reg.status).toBe(201);
    expect(typeof reg.body.workId).toBe("string");
    expect(typeof reg.body.completionToken).toBe("string");

    // Reject callback attempts that include forbidden target/override fields.
    for (const badBody of [
      { status: "completed", botId: "other-bot" },
      { status: "completed", threadId: "other-thread" },
      { status: "completed", prompt: "override prompt" },
      { status: "completed", sessionId: "s-1" },
      { status: "completed", cursor: "c-1" },
      { status: "completed", model: "other" },
      { status: "completed", approval: "full" },
      { status: "completed", permissions: "all" },
      { status: "completed", path: "/etc/passwd" },
      { status: "in_progress" },
    ]) {
      const bad = await f.post(`/api/internal/background-work/${reg.body.workId}/complete`, badBody, reg.body.completionToken);
      expect(bad.status).toBe(400);
    }

    // Wrong token is rejected with 401.
    expect((await f.post(`/api/internal/background-work/${reg.body.workId}/complete`, { status: "completed" }, "wrong")).status).toBe(401);

    // Valid completion succeeds and returns runId; duplicate retry returns the same runId.
    const first = await f.post(`/api/internal/background-work/${reg.body.workId}/complete`, {
      status: "completed", summary: "Downloaded 12 tracks",
    }, reg.body.completionToken);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, workId: reg.body.workId, duplicate: false });
    expect(typeof first.body.runId).toBe("string");

    const retry = await f.post(`/api/internal/background-work/${reg.body.workId}/complete`, {
      status: "completed", summary: "Downloaded 12 tracks",
    }, reg.body.completionToken);
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ ok: true, workId: reg.body.workId, runId: first.body.runId, duplicate: true });

    // Conflicting terminal payload is rejected with 409 without replacing first result.
    const conflict = await f.post(`/api/internal/background-work/${reg.body.workId}/complete`, {
      status: "failed", summary: "timed out",
    }, reg.body.completionToken);
    expect(conflict.status).toBe(409);
    expect(conflict.body.runId).toBe(first.body.runId);

    await f.routines.tick();
    expect(f.started).toHaveLength(1);
    expect(f.started[0].botId).toBe("bot-1");
    expect(f.started[0].threadId).toBe("thread-1");
    expect(f.started[0].runId).toBe(first.body.runId);
    expect(f.routines.listRuns()[0].webhookId).toBe(stableThreadWorkQueueId("bot-1", "thread-1"));
  });

  it("enforces expiry, target deletion, and loopback boundary", async () => {
    let now = 10_000;
    let alive = true;
    const f = await startFixture({
      now: () => now,
      targetAlive: (botId, threadId) => alive && botId === "bot-1" && threadId === "thread-1",
    });

    const reg1 = await f.post("/api/internal/background-work/register", {
      source: "deepseek", label: "expires", ttlMs: 1_000,
    }, "turn-cap");
    expect(reg1.status).toBe(201);
    now += 2_000;
    const expired = await f.post(`/api/internal/background-work/${reg1.body.workId}/complete`, {
      status: "completed",
    }, reg1.body.completionToken);
    expect(expired.status).toBe(410);

    const reg2 = await f.post("/api/internal/background-work/register", {
      source: "deepseek", label: "deleted",
    }, "turn-cap");
    expect(reg2.status).toBe(201);
    alive = false;
    const deleted = await f.post(`/api/internal/background-work/${reg2.body.workId}/complete`, {
      status: "completed",
    }, reg2.body.completionToken);
    expect(deleted.status).toBe(410);

    // Non-loopback session callers are rejected at the route boundary.
    const remote = await startFixture({
      auth: {
        kind: "session",
        via: "bearer",
        scopes: ["admin", "client"],
        session: {
          id: "s1", tokenHash: "0".repeat(64), label: "Remote", scopes: ["admin", "client"], createdAt: 1, lastSeenAt: 1, expiresAt: 999_999,
        },
      },
    });
    const denied = await remote.post("/api/internal/background-work/register", {
      source: "deepseek", label: "remote",
    }, "turn-cap");
    expect(denied.status).toBe(403);
  });

  it("returns 500 for unexpected host errors and re-checks active turn refusal after reading body", async () => {
    const unexpected = await startFixture({
      enqueue: () => { throw new Error("unexpected db failure"); },
    });
    const reg = await unexpected.post("/api/internal/background-work/register", {
      source: "deepseek", label: "boom",
    }, "turn-cap");
    expect(reg.status).toBe(201);
    const failed = await unexpected.post(`/api/internal/background-work/${reg.body.workId}/complete`, {
      status: "completed",
    }, reg.body.completionToken);
    expect(failed.status).toBe(500);

    // First resolve returns no refusal; second (post-body) returns a refusal.
    let resolveCount = 0;
    const midTurn = await startFixture({
      turnAuth: () => (++resolveCount === 1
        ? { turn: { botId: "bot-1", threadId: "thread-1", generation: "gen-live" } }
        : { turn: { botId: "bot-1", threadId: "thread-1", generation: "gen-live" }, refusal: "Turn ended while posting" }),
    });
    const refused = await midTurn.post("/api/internal/background-work/register", {
      source: "deepseek", label: "late",
    }, "turn-cap");
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("Turn ended while posting");
  });

  it("accepts \\uXXXX-escaped JSON summaries within 4,000 code units", async () => {
    const f = await startFixture();
    const reg = await f.post("/api/internal/background-work/register", {
      source: "deepseek", label: "unicode",
    }, "turn-cap");
    expect(reg.status).toBe(201);

    const escaped = "\\u00e9".repeat(3_500);
    const res = await fetch(`${f.baseUrl}/api/internal/background-work/${reg.body.workId}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${reg.body.completionToken}` },
      body: `{"status":"completed","summary":"${escaped}"}`,
    });
    expect(res.status).toBe(200);
    expect(f.started[0].prompt).toContain("é".repeat(10));
  });
});

