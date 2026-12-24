import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createCheckBacks } from "../host/check-backs.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { WaitRecord } from "../waits.ts";
import { createBotPendingRoutes, type BotPendingDeps } from "./bot-pending.ts";
import { PASS, type RouteContext } from "./table.ts";

const T0 = Date.UTC(2026, 11, 14, 9, 0);
const HOUR = 60 * 60_000;
const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function ctx(path: string, method = "GET") {
  const sent: { status?: number; body?: Record<string, unknown> } = {};
  const context = { req: {} as RouteContext["req"], res: {} as RouteContext["res"], url: new URL(`http://x${path}`), path, method, auth,
    json: ((_res: unknown, status: number, value: Record<string, unknown>) => { sent.status = status; sent.body = value; }) as unknown as RouteContext["json"],
    readBody: (async () => undefined) as unknown as RouteContext["readBody"] } as RouteContext;
  return { context, sent };
}

function wait(id: string, threadId: string, label: string, expiresAt: number): WaitRecord {
  return { id, botId: "scout", threadId, label, condition: { kind: "bot_idle", botId: "other" } as unknown as WaitRecord["condition"], createdAt: T0, expiresAt, nextCheckAt: T0, errors: 0 };
}

function setup(over: Partial<BotPendingDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-bot-pending-"));
  dirs.push(dir);
  const checkBacks = createCheckBacks({ dataDir: dir, now: () => T0, alive: () => true, busy: () => false, line: () => undefined, start: async () => {}, log: () => {} });
  const origin = { kind: "user", request: "watch CI" } as const;
  const made = [["scout", "t1", "look at the build", T0 + 3 * HOUR], ["scout", "t2", "send the recap", T0 + HOUR], ["other", "t3", "not this bot's", T0 + HOUR]] as const;
  for (const [botId, threadId, note, dueAt] of made) expect(checkBacks.create({ botId, threadId, note, dueAt, zone: "UTC", origin }).ok).toBe(true);
  const waits = [wait("w1", "t1", "Wait for the deploy", T0 + 2 * HOUR), wait("w2", "t9", "Someone else's chat", T0 + 4 * HOUR), wait("w3", "room", "A room's conversation", T0 + HOUR)];
  const route = createBotPendingRoutes({
    checkBacks, waits: { list: (botId) => waits.filter((one) => one.botId === botId) },
    bots: () => ["scout", "other"], botOf: (threadId) => threadId === "room" ? undefined : threadId === "t3" ? "other" : "scout",
    visible: () => ({ bot: () => true, thread: (threadId) => threadId !== "t9" }), ...over,
  });
  return async (path: string, method?: string) => {
    const { context, sent } = ctx(path, method);
    return { out: await route(context), ...sent };
  };
}

describe("GET /api/bots/:botId/pending", () => {
  it("lists the bot's check-backs and waits in its own conversations the viewer sees, soonest first", async () => {
    const got = await setup()("/api/bots/scout/pending");
    expect(got.status).toBe(200);
    const items = got.body!.items as { kind: string; threadId: string; text: string; at: number }[];
    expect(items.map(({ kind, threadId, text, at }) => [kind, threadId, text, at])).toEqual([
      ["checkBack", "t2", "send the recap", T0 + HOUR],
      ["wait", "t1", "Wait for the deploy", T0 + 2 * HOUR],
      ["checkBack", "t1", "look at the build", T0 + 3 * HOUR],
    ]);
  });

  it("refuses a bot the viewer can't see as missing", async () => {
    const got = await setup({ visible: () => ({ bot: () => false, thread: () => true }) })("/api/bots/scout/pending");
    expect(got.status).toBe(404);
    expect(got.body).toEqual({ error: "No such bot." });
  });

  it("refuses a bot that doesn't exist or a broken id as missing", async () => {
    const call = setup();
    expect((await call("/api/bots/gone/pending")).status).toBe(404);
    expect((await call("/api/bots/%E0%A4/pending")).status).toBe(404);
  });

  it("only reads, and leaves other paths alone", async () => {
    const call = setup();
    expect((await call("/api/bots/scout/pending", "POST")).status).toBe(405);
    expect((await call("/api/bots/scout/tasks")).out).toBe(PASS);
  });
});

describe("GET /api/pending", () => {
  it("lists every bot's pending items with their bot, soonest first", async () => {
    const got = await setup()("/api/pending");
    expect(got.status).toBe(200);
    const items = got.body!.items as { botId: string; kind: string; threadId: string; at: number }[];
    expect(items.map(({ botId, kind, threadId, at }) => [botId, kind, threadId, at])).toEqual([
      ["scout", "checkBack", "t2", T0 + HOUR],
      ["other", "checkBack", "t3", T0 + HOUR],
      ["scout", "wait", "t1", T0 + 2 * HOUR],
      ["scout", "checkBack", "t1", T0 + 3 * HOUR],
    ]);
  });

  it("leaves out bots and conversations the viewer can't see", async () => {
    const got = await setup({ visible: () => ({ bot: (botId) => botId === "other", thread: () => true }) })("/api/pending");
    expect((got.body!.items as { botId: string }[]).map((item) => item.botId)).toEqual(["other"]);
    const hidden = await setup({ visible: () => ({ bot: () => true, thread: (threadId) => threadId !== "t3" && threadId !== "t9" }) })("/api/pending");
    expect((hidden.body!.items as { threadId: string }[]).map((item) => item.threadId)).toEqual(["t2", "t1", "t1"]);
  });

  it("only reads", async () => {
    expect((await setup()("/api/pending", "POST")).status).toBe(405);
  });
});
