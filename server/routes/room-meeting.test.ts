import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { createRoomMeetings } from "../room-meetings.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import { callRoute } from "./call-route.ts";
import { createInternalMeetingWorkRoute, createRoomMeetingRoutes } from "./room-meeting.ts";
import { PASS } from "./table.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const room = { id: "room-1", name: "Launch", dm: false, memberIds: ["theo", "maya"] } as unknown as GroupRecord;
const auth = { kind: "loopback", scopes: [] } as unknown as RequestAuth;
const client = "window-aaaaaaaa";

function setup(refusal: ReturnType<Parameters<typeof createRoomMeetingRoutes>[0]["refusal"]> = null) {
  const dir = mkdtempSync(join(tmpdir(), "omb-room-meeting-routes-"));
  dirs.push(dir);
  let threads = 0;
  const meetings = createRoomMeetings({ dataDir: dir, thread: () => ({ threadId: `thread-${++threads}` }), stopThread: vi.fn(), ended: vi.fn() });
  const opened = vi.fn();
  const route = createRoomMeetingRoutes({
    meetings, group: (id) => (id === room.id ? room : null), refusal: () => refusal, actor: () => "owner", sender: () => undefined, opened,
    groupWire: () => ({ id: room.id, tasks: [{ threadId: "thread-1", title: "Meeting · 18 Dec" }] }) as never,
    openItems: () => ({ theo: 2 }),
  });
  const call = (method: string, path: string, body?: unknown) => callRoute(route, { method, path, body, auth });
  return { meetings, call, opened };
}

describe("room meeting routes", () => {
  it("starts a meeting once per send, with its own thread", async () => {
    const { call, opened } = setup();
    const first = await call("POST", "/api/groups/room-1/meetings", { sendId: "send-aaaaaaaaaaaaaaaa", title: "Meeting · 18 Dec", client });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ meeting: { threadId: "thread-1", title: "Meeting · 18 Dec", state: "open" }, task: { threadId: "thread-1" } });
    const again = await call("POST", "/api/groups/room-1/meetings", { sendId: "send-aaaaaaaaaaaaaaaa", title: "Meeting · 18 Dec", client });
    expect(again.status).toBe(200);
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("refuses a bad body, a missing room and a refused start", async () => {
    expect((await setup().call("POST", "/api/groups/room-1/meetings", { sendId: "send-aaaaaaaaaaaaaaaa", title: "x", client, extra: 1 })).status).toBe(400);
    expect((await setup().call("POST", "/api/groups/room-1/meetings", { sendId: "send-aaaaaaaaaaaaaaaa", title: "x", client: "short" })).status).toBe(400);
    expect((await setup().call("POST", "/api/groups/room-9/meetings", { sendId: "send-aaaaaaaaaaaaaaaa", title: "x", client })).status).toBe(404);
    const refused = await setup({ status: 409, code: "restarting", error: "Restarting." }).call("POST", "/api/groups/room-1/meetings", { sendId: "send-aaaaaaaaaaaaaaaa", title: "x", client });
    expect(refused).toEqual({ status: 409, body: { error: "Restarting.", code: "restarting" } });
  });

  it("keeps the meeting going and ends it only for the window that started it", async () => {
    const { call, meetings } = setup();
    const { body } = await call("POST", "/api/groups/room-1/meetings", { sendId: "send-aaaaaaaaaaaaaaaa", title: "Meeting", client });
    const id = (body.meeting as { id: string }).id;
    expect((await call("POST", `/api/groups/room-1/meetings/${id}/beat`, { client })).status).toBe(200);
    expect((await call("POST", `/api/groups/room-1/meetings/${id}/end`, { client: "window-bbbbbbbb" })).body).toMatchObject({ code: "not_your_meeting" });
    expect((await call("GET", `/api/groups/room-1/meetings/${id}/open-items?client=${client}`)).body).toEqual({ counts: { theo: 2 } });
    const ended = await call("POST", `/api/groups/room-1/meetings/${id}/end`, { client });
    expect(ended.body).toMatchObject({ meeting: { state: "ended" }, summary: { minutes: 1, items: 0 } });
    expect(meetings.get(id)?.endReason).toBe("hung_up");
    expect((await call("POST", `/api/groups/room-1/meetings/${id}/end`, { client })).body).not.toHaveProperty("summary");
    expect((await call("POST", `/api/groups/room-1/meetings/${id}/beat`, { client })).body).toMatchObject({ code: "meeting_over" });
  });
});

describe("meeting_work route", () => {
  it("saves work for the calling bot only, in its meeting's thread, while the meeting is open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-meeting-work-"));
    dirs.push(dir);
    const meetings = createRoomMeetings({ dataDir: dir, thread: () => ({ threadId: "thread-m" }), stopThread: vi.fn(), ended: vi.fn() });
    const started = meetings.start({ groupId: "room-1", title: "Meeting", startKey: "k", starter: { actor: "owner", client } });
    if ("status" in started) throw new Error(started.error);
    const noted = vi.fn();
    const requireActive = vi.fn();
    const route = createInternalMeetingWorkRoute({ meetings, group: (threadId) => (threadId === "thread-m" ? room : null), noted });
    const call = async (bot: string, threadId: string, body: unknown) => {
      let reply: { status: number; body: Record<string, unknown> } | null = null;
      const out = await route({
        method: "POST", path: "/api/internal/meeting-work", req: {} as IncomingMessage, res: {} as ServerResponse,
        json: (_res, status, value) => { reply = { status, body: value as Record<string, unknown> }; }, readBody: async () => body,
        bot: { id: bot, name: bot } as BotRecord, threadId, requireActive,
      });
      return out === PASS ? null : reply!;
    };
    expect(await call("theo", "thread-m", { action: "take", title: "Fix the footer", details: "Safari" })).toMatchObject({ status: 200, body: { saved: "Fix the footer" } });
    expect(requireActive).toHaveBeenCalled();
    expect(noted).toHaveBeenCalledWith(expect.objectContaining({ id: started.meeting.id }), expect.objectContaining({ id: "theo" }), expect.objectContaining({ title: "Fix the footer" }), "take");
    expect(await call("stranger", "thread-m", { action: "take", title: "x" })).toMatchObject({ status: 403 });
    expect(await call("theo", "thread-other", { action: "take", title: "x" })).toMatchObject({ status: 403 });
    expect(await call("theo", "thread-m", { action: "take", title: "x", for: "maya" })).toMatchObject({ status: 400 });
    expect(await call("theo", "thread-m", { action: "drop", title: "fix the footer" })).toMatchObject({ status: 200, body: { dropped: "Fix the footer" } });
    meetings.end(started.meeting.id, "hung_up");
    expect(await call("theo", "thread-m", { action: "take", title: "Late" })).toMatchObject({ status: 409 });
  });
});
