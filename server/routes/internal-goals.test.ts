import { describe, expect, it } from "vitest";

import type { LiveGoalRun } from "../host/goal-cards.ts";
import type { BotRecord } from "../store.ts";
import { createInternalGoalRoutes } from "./internal-goals.ts";

const bot = { id: "bot-1", name: "Solo", color: "blue" } as BotRecord;

function live(goal: string): LiveGoalRun {
  return {
    runId: "r1",
    cardMessageId: "card",
    goal,
    coordinatorBotId: bot.id,
    coordinatorName: bot.name,
    turnCount: 1,
    maxTurns: 13,
    startedAt: 1,
    finished: false,
  };
}

async function call(body: unknown, opts: {
  owns?: boolean;
  room?: boolean;
  refuse?: { status: number; body: Record<string, unknown> } | null;
  current?: LiveGoalRun;
  start?: () => void;
  update?: (text: string) => LiveGoalRun;
  complete?: () => boolean;
} = {}) {
  let current = opts.current;
  const route = createInternalGoalRoutes({
    from: bot,
    fromThreadId: "t-own",
    ownsThread: () => opts.owns ?? true,
    room: () => opts.room ?? false,
    refuse: () => opts.refuse ?? null,
    goals: {
      start: () => { opts.start?.(); current = live(typeof (body as { goal?: string }).goal === "string" ? (body as { goal: string }).goal.trim() : ""); return { id: "m1" } as never; },
      update: (_threadId, text) => { current = opts.update?.(text) ?? live(text); return current; },
      complete: () => { const ok = opts.complete?.() ?? Boolean(current); if (ok) current = undefined; return ok; },
      current: () => current,
    },
    readBody: async () => body,
  });
  let status = 0;
  let answer: Record<string, unknown> | undefined;
  const handled = await route({ res: {}, path: "/api/internal/goal", method: "POST", json: (_res: unknown, code: number, value: never) => { status = code; answer = value; } } as never);
  return { status, answer: answer!, handled };
}

describe("POST /api/internal/goal", () => {
  it("creates, updates and completes the live goal on this conversation", async () => {
    const created = await call({ action: "create", goal: "  Finish the integration work  " });
    expect(created.status).toBe(200);
    expect(created.answer).toMatchObject({ action: "create", goal: "Finish the integration work", status: "working" });

    const updated = await call({ action: "update", goal: "Pass acceptance" }, { current: live("Finish the integration work") });
    expect(updated.status).toBe(200);
    expect(updated.answer).toMatchObject({ action: "update", goal: "Pass acceptance", status: "working" });

    const completed = await call({ action: "complete", detail: "Acceptance passed." }, { current: live("Pass acceptance") });
    expect(completed.status).toBe(200);
    expect(completed.answer).toMatchObject({ action: "complete", goal: "Pass acceptance", status: "completed", detail: "Acceptance passed." });
  });

  it("refuses a room, a conversation that is not the sender's, a missing goal line, and complete with no live goal", async () => {
    expect((await call({ action: "create", goal: "Ship it" }, { room: true })).status).toBe(400);
    expect((await call({ action: "create", goal: "Ship it" }, { owns: false })).status).toBe(403);
    expect((await call({ action: "create", goal: "   " })).status).toBe(400);
    expect((await call({ action: "complete" })).status).toBe(409);
    expect((await call({ action: "rename" })).status).toBe(400);
  });

  it("reuses the person's send refusal when a goal cannot start", async () => {
    const refused = await call({ action: "create", goal: "Ship it" }, { refuse: { status: 409, body: { error: "spend cap" } } });
    expect(refused).toMatchObject({ status: 409, answer: { error: "spend cap" } });
  });
});
