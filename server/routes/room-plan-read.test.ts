import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import type { GroupRecord } from "../store.ts";
import type { RoomPlanStore } from "../room-plan-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createRoomPlanRoutes } from "./room-plan.ts";
import { PASS } from "./table.ts";

const group = { id: "room-1", dm: false, memberIds: ["bot-1"] } as GroupRecord;
const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;

function setup(options: { group?: GroupRecord | null; visible?: boolean } = {}) {
  const snapshot = vi.fn(() => ({ summary: "Ship it.", summary_revision: "s1", pages: [{ slug: "goal", title: "Goal", kind: "plan" }] }));
  const call = vi.fn(async () => ({ status: 200, body: { slug: "goal", title: "Goal", content: "Finish the export." } }));
  const route = createRoomPlanRoutes({
    group: () => (options.group === undefined ? group : options.group),
    visible: () => options.visible !== false,
    plans: { snapshot, call } as unknown as RoomPlanStore,
  });
  const invoke = async (path: string, method = "GET") => {
    const sent: { status?: number; body?: unknown } = {};
    const result = await route({
      method, path, req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(path, "http://localhost"),
      auth, readBody: async () => ({}),
      json: ((_res: ServerResponse, status: number, value: unknown) => { sent.status = status; sent.body = value; }) as never,
    });
    return { result, sent };
  };
  return { snapshot, call, invoke };
}

describe("the room plan read routes", () => {
  it("lists a visible room's plan pages", async () => {
    const f = setup();
    expect(await f.invoke("/api/groups/room-1/plan")).toMatchObject({
      sent: { status: 200, body: { summary: "Ship it.", pages: [{ slug: "goal", title: "Goal" }] } },
    });
    expect(f.snapshot).toHaveBeenCalledWith("room-1");
  });

  it("reads one page's content", async () => {
    const f = setup();
    expect(await f.invoke("/api/groups/room-1/plan/goal")).toMatchObject({
      sent: { status: 200, body: { slug: "goal", content: "Finish the export." } },
    });
    expect(f.call).toHaveBeenCalledWith("room-1", { id: "reader", name: "Reader" }, { action: "read", slug: "goal" });
  });

  it("hides a missing room, a DM, and a room this person cannot see", async () => {
    for (const options of [{ group: null }, { group: { ...group, dm: true } }, { visible: false }]) {
      const f = setup(options);
      expect(await f.invoke("/api/groups/room-1/plan")).toMatchObject({ sent: { status: 404 } });
      expect(f.snapshot).not.toHaveBeenCalled();
    }
  });

  it("leaves other routes alone", async () => {
    const f = setup();
    expect((await f.invoke("/api/groups/room-1/threads/summary")).result).toBe(PASS);
    expect((await f.invoke("/api/groups/room-1/plan", "POST")).result).toBe(PASS);
  });
});
