import { generateKeyPairSync, sign } from "node:crypto";
import { createSpeechApprovals } from "./speech-approvals.ts";
import { cancelChannelMessage, queuedChannelSends, restoreChannelMessages } from "../channel-queue.ts";
import { describe, expect, it, vi } from "vitest";
import { SendSequencer } from "../send-idempotency.ts";
import { createChannelRoutes, type ChannelRouteDeps } from "./channels.ts";

const target = { threadId: "active", meetingId: "meeting-one" };

function fixture(unavailable = false) {
  const approvals = createSpeechApprovals();
  const lifetime = new AbortController();
  const mac = generateKeyPairSync("ed25519");
  function approve(audience: string, line?: { text: string; sendId: string }) {
    const challenge = approvals.challenge(audience, lifetime.signal, () => ({ id: "mac", key: mac.publicKey }), line);
    return challenge.confirm(sign(null, challenge.payload, mac.privateKey));
  }
  const room = { id: "room", name: "Launch", defaultResponder: { kind: "everyone" }, threadId: "feed", memberIds: ["a", "link-b"] };
  const far = { id: "link-b", name: "Bee", place: "Lab", state: "ok" };
  const people = [{ key: "person", name: "Pat", email: "pat@example.invalid" }];
  const working = vi.fn(() => false);
  const start = vi.fn(() => ({ id: "posted" }));
  const holds = vi.fn();
  const board = vi.fn();
  const shown = vi.fn(() => true);
  const session = { live: true, id: "session" };
  const meetingLine = vi.fn((_auth: unknown, _id: string, thread: string, meeting: string) =>
    thread === target.threadId && meeting === target.meetingId ? null : { status: 409, code: "meeting_over" });
  const route = createChannelRoutes({
    admitSpeech: approvals.admit,
    store: {
      group: () => room,
      groupTaskByThread: () => ({}),
      groupTasks: () => [target],
      bot: (id: string) => id === "a" ? { id, name: "Ana" } : id === far.id ? far : undefined,
    },
    meetingLine, pairedDesktop: true, cfg: {}, routines: () => null, publicGroupState: () => ({ ...room, farMembers: [far] }),
    threadOwnerChoices: () => unavailable ? undefined : people, threadShown: shown,
    groupThreadIsWorking: working, startGroupTurn: start, applyRoomHoldsFromMessage: holds,
    boardReply: board, usageTriggerFor: () => ({ kind: "user" }), messageSender: () => undefined,
    resolveReplyTarget: () => undefined, sendSequencer: new SendSequencer(), sessionLive: () => session.live,
  } as unknown as ChannelRouteDeps);
  async function request(body?: Record<string, unknown>, kind = "session", path = "/api/groups/room/speech", drop?: "aborted" | "destroyed" | "revoked") {
    const json = vi.fn();
    const req = { headers: {}, aborted: false };
    const res = { setHeader: vi.fn(), destroyed: false };
    await route({ method: body ? "POST" : "GET", path, auth: kind.startsWith("paired:") ? { kind: "loopback", companionDevice: kind.slice(7) } : { kind, session: { id: session.id } }, res, req,
      json, readBody: async () => {
        req.aborted = drop === "aborted";
        res.destroyed = drop === "destroyed";
        if (drop === "revoked") session.live = false;
        return body;
      } } as unknown as Parameters<typeof route>[0]);
    const call = json.mock.calls[0];
    return { status: call?.[1] ?? 404, data: call?.[2] };
  }
  async function line() {
    const { status, data } = await request(target);
    expect(status).toBe(200);
    expect(data).toMatchObject({ name: "Launch", members: [{ name: "Ana" }, { name: "Bee", place: "Lab" }], people: [{ name: "Pat" }] });
    expect(data.people[0]).not.toHaveProperty("key");
    return { grant: approve(data.audience), text: "hello", ...target, audience: data.audience };
  }
  return { approve, lifetime, session, meetingLine, room, far, people, shown, working, start, holds, board, request, line };
}

describe("confirmed room speech", () => {
  it("refuses a team room when the reader list is unavailable", async () => {
    expect((await fixture(true).request(target)).status).toBe(409);
  });
  it("binds meeting speech to the confirming session", async () => {
    const f = fixture();
    const line = await f.line();
    f.session.id = "other";
    expect((await f.request(line)).status).toBe(409);
    expect(f.start).not.toHaveBeenCalled();
  });
  it("posts immediately to the confirmed audience", async () => {
    const f = fixture();
    expect((await f.request(await f.line())).status).toBe(202);
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.start.mock.calls[0]?.at(-1)).toMatchObject(target);
    expect(f.holds).not.toHaveBeenCalled();
    expect(f.board).not.toHaveBeenCalled();
  });
  it("never falls back to the room feed or a replacement meeting", async () => {
    const f = fixture();
    const line = await f.line();
    for (const extra of [{ meetingId: undefined }, { mentions: ["a"] }, { meetingId: "meeting-other" }]) {
      expect((await f.request({ ...line, ...extra })).status).toBeGreaterThanOrEqual(400);
    }
    f.meetingLine.mockReturnValue({ status: 409, code: "meeting_over" });
    expect((await f.request(line)).status).toBe(409);
    expect(f.start).not.toHaveBeenCalled();
  });
  it.each(["aborted", "destroyed", "revoked"] as const)("drops room speech when the connection is %s before admission", async state => {
    const f = fixture();
    const result = await f.request(await f.line(), "session", "/api/groups/room/speech", state);
    expect(result.status).toBe(409);
    expect(result.data.code).toBe("speech_changed");
    expect(f.start).not.toHaveBeenCalled();
    expect(f.holds).not.toHaveBeenCalled();
    expect(f.board).not.toHaveBeenCalled();
    expect(queuedChannelSends("active")).toBe(0);
  });
  it("keeps a completed typed message when the response connection closes", async () => {
    const f = fixture();
    const typed = await f.request({ text: "typed", threadId: target.threadId }, "session", "/api/groups/room/messages", "destroyed");
    expect(typed.status).toBe(202);
    expect(f.start).toHaveBeenCalledOnce();
  });
  it("drops busy speech before applying holds, resuming a board or queuing", async () => {
    const f = fixture();
    f.working.mockReturnValue(true);
    expect(await f.request(await f.line())).toMatchObject({ status: 409, data: { code: "speech_busy" } });
    expect(f.start).not.toHaveBeenCalled();
    expect(f.holds).not.toHaveBeenCalled();
    expect(f.board).not.toHaveBeenCalled();
  });
  it("restores only the typed line after a busy send", async () => {
    const f = fixture();
    f.working.mockReturnValue(true);
    await f.request(await f.line());
    const typed = await f.request({ text: "typed", threadId: target.threadId }, "session", "/api/groups/room/messages");
    expect(typed.data.queued).toBe(true);
    restoreChannelMessages();
    expect(queuedChannelSends("active")).toBe(1);
    expect(cancelChannelMessage("room", typed.data.queueId)).toBe(true);
    expect(queuedChannelSends("active")).toBe(0);
  });
  it.each(["thread", "person", "bot", "link", "missing", "hidden", "offline"])("rejects a changed %s", async change => {
    const f = fixture();
    const line = await f.line();
    if (change === "thread") line.threadId = "feed";
    if (change === "person") f.people[0]!.key = "different";
    if (change === "bot") f.room.memberIds.shift();
    if (change === "link") f.far.place = "other";
    if (change === "missing") f.room.memberIds.push("unknown");
    if (change === "hidden") f.shown.mockReturnValue(false);
    if (change === "offline") f.far.state = "off";
    expect((await f.request(line)).status).toBe(409);
    expect(f.start).not.toHaveBeenCalled();
    expect(f.holds).not.toHaveBeenCalled();
  });
  it("requires a session, an explicit target and no retry or goal fields", async () => {
    const f = fixture();
    expect((await f.request(undefined, "loopback")).status).toBe(403);
    const line = await f.line();
    for (const extra of [{ threadId: undefined }, { audience: null }, { sendId: "retry" }, { mode: "goal" }]) {
      expect((await f.request({ ...line, ...extra })).status).toBe(400);
    }
    expect(f.start).not.toHaveBeenCalled();
  });
});

it("requires the same paired device and room membership on the spoken turn", async () => {
  const f = fixture();
  const destination = await f.request(target, "paired:mac-one");
  expect(destination.status).toBe(200);
  expect(destination.data.paired).toBe(true);
  const line = { text: "hello", ...target, audience: destination.data.audience };
  expect((await f.request(line, "paired:mac-two")).status).toBe(409);
  expect((await f.request(line)).status).toBe(409);
  f.room.memberIds.pop();
  expect((await f.request(line, "paired:mac-one")).status).toBe(409);
  expect(f.start).not.toHaveBeenCalled();
});

it.each(["session", "paired:mac-one"])("rejects widget fields and unapproved room speech for %s", async kind => {
  const f = fixture();
  const { data } = await f.request(target, kind);
  const line = { text: "hello", ...target, audience: data.audience };
  expect((await f.request({ ...line, widgetAction: {} }, kind)).status).toBe(400);
  expect((await f.request(line, kind)).status).toBe(403);
  expect(f.start).not.toHaveBeenCalled();
  expect(f.holds).not.toHaveBeenCalled();
  expect(f.board).not.toHaveBeenCalled();
});

it.each(["session", "paired:mac-one"])("limits room approval to one live call for %s", async kind => {
  const f = fixture();
  const { data: { audience } } = await f.request(target, kind);
  const line = { audience, grant: f.approve(audience), text: "hello", ...target };
  expect((await f.request(line, kind)).status).toBe(202);
  expect((await f.request({ ...line, text: "more" }, kind)).status).toBe(202);
  f.people[0]!.key = "different";
  const changed = await f.request(target, kind);
  expect((await f.request({ ...line, audience: changed.data.audience }, kind)).status).toBe(403);
  f.people[0]!.key = "person";
  f.lifetime.abort();
  expect((await f.request(line, kind)).status).toBe(403);
  expect(f.start).toHaveBeenCalledTimes(2);
});
