import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { denyReason } from "../companion/src/routes.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";

describe("a room meeting from a phone on a desktop pairing", () => {
  let fixture: VerificationServer;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", origin: fixture.info.url, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  };
  const phone = (method: string, path: string, body?: unknown) => {
    expect(denyReason({ method, path: path.split("?")[0]!, authenticated: true }), `companion refuses ${method} ${path}`).toBeNull();
    return call(method, path, body, { "x-openmausbot-companion": "1" });
  };
  let roomId = "";

  beforeAll(async () => {
    fixture = await launchVerificationServer();
    const ids: string[] = [];
    for (const name of ["Ada", "Bo"]) ids.push((await call("POST", "/api/bots", { name })).body.bot.id);
    const room = await call("POST", "/api/groups", { name: "Standup", memberIds: ids, setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    expect(room.status, room.text).toBe(201);
    roomId = room.body.group.id;
  });
  afterAll(async () => {
    await fixture?.close();
  });

  it("starts, keeps and ends a meeting only for the client that started it", async () => {
    const mine = { client: "phone-aaaaaaaa" };
    const theirs = { client: "phone-bbbbbbbb" };
    const started = await phone("POST", `/api/groups/${roomId}/meetings`, { sendId: "meeting-11111111-1111-4111-8111-111111111111", title: "Meeting", ...mine });
    expect(started.status, started.text).toBe(201);
    const { id, threadId } = started.body.meeting;
    expect(started.body.group.tasks.some((task: { threadId: string }) => task.threadId === threadId)).toBe(true);

    expect((await phone("POST", `/api/groups/${roomId}/meetings/${id}/beat`, mine)).status).toBe(200);
    expect((await phone("POST", `/api/groups/${roomId}/meetings/${id}/hearing`, mine)).status).toBe(200);
    expect((await phone("POST", `/api/groups/${roomId}/meetings/${id}/beat`, theirs)).status).toBeGreaterThanOrEqual(400);
    expect((await phone("GET", `/api/groups/${roomId}/meetings/${id}/open-items?client=${theirs.client}`)).status).toBe(403);
    expect((await phone("POST", `/api/groups/${roomId}/meetings/${id}/end`, theirs)).status).toBe(403);
    // A second start in the same room while this one is open is refused.
    const again = await phone("POST", `/api/groups/${roomId}/meetings`, { sendId: "meeting-22222222-2222-4222-8222-222222222222", title: "Meeting", ...theirs });
    expect(again.status, again.text).toBe(409);

    const items = await phone("GET", `/api/groups/${roomId}/meetings/${id}/open-items?client=${mine.client}`);
    expect(items.status, items.text).toBe(200);
    expect(items.body.counts).toEqual(expect.any(Object));
    const ended = await phone("POST", `/api/groups/${roomId}/meetings/${id}/end`, mine);
    expect(ended.status, ended.text).toBe(200);
    expect(ended.body.meeting.state).toBe("ended");
    expect(ended.body.summary).toMatchObject({ bots: 2, items: 0 });
  });
});
