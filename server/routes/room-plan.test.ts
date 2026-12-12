import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import type { BotRecord, GroupRecord } from "../store.ts";
import type { RoomPlanResult, RoomPlanStore } from "../room-plan-store.ts";
import { createInternalRoomPlanRoutes } from "./room-plan.ts";
import { PASS } from "./table.ts";

const bot = { id: "bot-1", name: "Atlas" } as BotRecord;
const group = { id: "room-1", dm: false, memberIds: ["bot-1"] } as GroupRecord;

function setup(groupValue: GroupRecord | null = group) {
  const call = vi.fn(async (): Promise<RoomPlanResult> => ({ status: 200, body: { ok: true } }));
  const handoffWritten = vi.fn();
  const route = createInternalRoomPlanRoutes({ group: () => groupValue, plans: { call } as unknown as RoomPlanStore, handoffWritten });
  const requireActive = vi.fn();
  const invoke = async (body: Record<string, unknown> = { action: "list" }) => {
    const sent: { status?: number; body?: unknown } = {};
    const result = await route({
      method: "POST", path: "/api/internal/room-plan", req: {} as IncomingMessage, res: {} as ServerResponse,
      readBody: async () => body, bot, threadId: "thread-1", requireActive,
      json: ((_res: ServerResponse, status: number, value: unknown) => { sent.status = status; sent.body = value; }) as never,
    });
    return { result, sent };
  };
  return { call, handoffWritten, requireActive, invoke };
}

describe("the internal room plan route", () => {
  it("binds group and author identity from the capability, never caller fields", async () => {
    const f = setup();
    expect(await f.invoke({ action: "write", slug: "goal", title: "Goal", content: "Ship", groupId: "other", fromBotId: "other" })).toMatchObject({ sent: { status: 200, body: { ok: true } } });
    expect(f.call).toHaveBeenCalledWith("room-1", { id: "bot-1", name: "Atlas" }, expect.objectContaining({ action: "write", groupId: "other" }));
    expect(f.requireActive).toHaveBeenCalledOnce();
  });

  it("refuses direct chats, DMs and bots outside the room", async () => {
    for (const candidate of [null, { ...group, dm: true }, { ...group, memberIds: ["other"] }]) {
      const f = setup(candidate as GroupRecord);
      expect(await f.invoke()).toMatchObject({ sent: { status: 403 } });
      expect(f.call).not.toHaveBeenCalled();
      expect(f.requireActive).not.toHaveBeenCalled();
    }
  });

  it("marks a requested compaction handoff only after a successful handoff write", async () => {
    const f = setup();
    f.call.mockResolvedValueOnce({ status: 200, body: { ok: true, kind: "handoff" } });
    await f.invoke({ action: "write", slug: "handoff", kind: "handoff", title: "Handoff", content: "Where I stopped" });
    expect(f.handoffWritten).toHaveBeenCalledWith("thread-1", "bot-1");
    f.handoffWritten.mockClear();
    f.call.mockResolvedValueOnce({ status: 200, body: { ok: true, kind: "handoff" } });
    await f.invoke({ action: "read", slug: "handoff" });
    expect(f.handoffWritten).not.toHaveBeenCalled();
  });

  it("leaves other routes alone", async () => {
    const f = setup();
    const route = createInternalRoomPlanRoutes({ group: () => group, plans: { call: f.call } as unknown as RoomPlanStore, handoffWritten: f.handoffWritten });
    expect(await route({ method: "GET", path: "/api/internal/room-plan", req: {} as IncomingMessage, res: {} as ServerResponse,
      readBody: async () => ({}), bot, threadId: "thread-1", requireActive: f.requireActive, json: vi.fn() as never })).toBe(PASS);
  });
});
