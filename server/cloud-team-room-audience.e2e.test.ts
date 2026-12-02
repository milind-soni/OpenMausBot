import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { startFakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { openSse } from "./testing/sse.ts";

const OWNER = { email: "olive@acme.test", role: "owner" as const };
const ADA = { email: "ada@acme.test", role: "member" as const };
const CLEO = { email: "cleo@acme.test", role: "member" as const };
const ENGINE = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/calls.json";
process.env.FAKE_CLAUDE_MARKER_REPLIES = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/replies.json";`;

async function withTeam(test: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try { await test(f); } finally { await f.fx.close(); }
}

async function setup(publicRoom = false) {
  const fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-audience-test", name: "Acme", engine: ENGINE, env: { OMB_BOT_BOX: "0" } } });
  const team = fx.team!;
  try {
    const owner = (await team.pair(OWNER)).token!;
    const ada = (await team.pair(ADA)).token!;
    const cleo = (await team.pair(CLEO)).token!;
    const create = async (name: string) => {
      const result = await team.as(owner, "POST", "/api/bots", { name, visibility: "everyone" });
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      return result.body.bot as { id: string; mainThreadId: string };
    };
    const sender = await create("Scout"), restricted = await create("Restricted"), target = await create("Helper");
    const created = await team.as(owner, "POST", "/api/groups", { name: "Private Planning", memberIds: [sender.id, restricted.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const room = created.body.group as { id: string; threadId: string };
    if (!publicRoom) {
      expect((await team.as(owner, "PATCH", `/api/bots/${restricted.id}`, { visibility: { people: [ADA.email] } })).status).toBe(200);
      expect((await team.as(owner, "PATCH", `/api/groups/${room.id}`, { memberIds: [sender.id] })).status).toBe(200);
    }
    expect((await team.as(cleo, "GET", `/api/threads/${room.threadId}/messages`)).status).toBe(publicRoom ? 200 : 404);
    const events = async () => openSse(`${team.base}/api/events`, { ...fx.edge, authorization: `Bearer ${ada}` });
    const messages = (token: string, threadId: string) => team.as(token, "GET", `/api/threads/${threadId}/messages?limit=200`);
    const script = (calls: unknown[], replies: Record<string, string> = {}) => {
      writeFileSync(join(team.home, "calls.json"), JSON.stringify(calls));
      writeFileSync(join(team.home, "replies.json"), JSON.stringify(replies));
    };
    return { fx, team, owner, ada, cleo, sender, target, room, events, messages, script };
  } catch (error) { await fx.close(); throw error; }
}

it("refuses a restricted room's explicit existing team thread without sending its message", () => withTeam(async f => {
  const message = "existing-team-thread-secret-5786";
  const before = await f.messages(f.cleo, f.target.mainThreadId);
  expect(before.status).toBe(200);
  f.script([{ name: "coordinate_bots", server: "agents", input: { bot_ids: [f.target.id], thread: f.target.mainThreadId, message } }]);
  const events = await f.events();
  try {
    const ended = events.until(frame => (frame.kind === "message" || frame.kind === "message.patch") && frame.threadId === f.room.threadId && frame.message?.turnTerminal === true, 60_000);
    const sent = await f.team.as(f.ada, "POST", `/api/groups/${f.room.id}/messages`, { text: "@Scout send the task", threadId: f.room.threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await ended;
    const room = await f.messages(f.ada, f.room.threadId);
    expect(JSON.stringify(room.body)).toContain("This room's work cannot be sent to a team-visible thread");
    const target = await f.messages(f.cleo, f.target.mainThreadId);
    expect(target.status).toBe(200);
    expect(JSON.stringify(target.body)).not.toContain(message);
    expect(target.body.messages.map((row: { id: string }) => row.id)).toEqual(before.body.messages.map((row: { id: string }) => row.id));
  } finally { events.close(); }
}), hostTimeout(120_000));

it("allows a public room to hand new work to a team-visible thread", async () => {
  const f = await setup(true);
  try {
    const message = "public-work-5786";
    f.script([{ name: "coordinate_bots", server: "agents", input: { bot_ids: [f.target.id], thread: "new", message } }], { "Brief from @Scout:": "public-result-5786" });
    const events = await f.events();
    try {
      const returned = events.until(frame => frame.kind === "message" && frame.threadId === f.room.threadId && frame.message?.roomRequest?.phase === "result", 45_000);
      const sent = await f.team.as(f.ada, "POST", `/api/groups/${f.room.id}/messages`, { text: "@Scout ask Helper", threadId: f.room.threadId });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      await returned;
      const bots = await f.team.as(f.cleo, "GET", "/api/bots");
      const target = (bots.body.bots as Array<{ id: string; tasks?: Array<{ threadId: string }> }>).find(bot => bot.id === f.target.id);
      const work = target?.tasks?.find(task => task.threadId !== f.target.mainThreadId)?.threadId;
      expect(work).toBeDefined();
      const output = await f.messages(f.cleo, work!);
      expect(output.status).toBe(200);
      expect(JSON.stringify(output.body)).toContain("public-result-5786");
      expect(JSON.stringify((await f.messages(f.cleo, f.room.threadId)).body)).toContain("public-result-5786");
    } finally { events.close(); }
  } finally { await f.fx.close(); }
}, hostTimeout(120_000));

it("keeps lane-initiated explicit work out of team-visible threads", () => withTeam(async f => {
  const lane = await f.team.as(f.owner, "POST", "/api/bots", { name: "LaneWorker", visibility: "everyone" });
  const other = await f.team.as(f.owner, "POST", "/api/bots", { name: "OtherWorker", visibility: "everyone" });
  expect(lane.status).toBe(201);
  expect(other.status).toBe(201);
  expect((await f.team.as(f.owner, "PATCH", `/api/groups/${f.room.id}`, { memberIds: [f.sender.id, lane.body.bot.id, other.body.bot.id] })).status).toBe(200);
  expect((await f.messages(f.cleo, f.room.threadId)).status).toBe(404);
  writeFileSync(join(f.team.home, "calls.json"), JSON.stringify({
    "lane-nested-5786": [{ name: "coordinate_bots", server: "agents", input: { bot_ids: [f.target.id], thread: "new", message: "lane-secret-5786" } }],
    "start-lanes-5786": [{ name: "coordinate_bots", server: "agents", input: { bot_ids: [lane.body.bot.id, other.body.bot.id], message: "lane-nested-5786" } }],
  }));
  const events = await f.events();
  try {
    const called = events.until(frame => frame.kind === "message.patch" && frame.threadId !== f.room.threadId && frame.message?.tool?.name === "coordinate_bots" && frame.message?.tool?.ok === false && JSON.stringify(frame.message.tool.input).includes("lane-secret-5786"), 60_000);
    const sent = await f.team.as(f.ada, "POST", `/api/groups/${f.room.id}/messages`, { text: "@Scout start-lanes-5786", threadId: f.room.threadId });
    expect(sent.status).toBe(202);
    await called;
    const bots = await f.team.as(f.ada, "GET", "/api/bots");
    const all = bots.body.bots as Array<{ id: string; tasks?: Array<{ threadId: string; openedBy?: { roomLane?: boolean } }> }>;
    const laneTask = all.find(bot => bot.id === lane.body.bot.id)?.tasks?.find(task => task.openedBy?.roomLane);
    expect(laneTask).toBeDefined();
    const laneMessages = await f.messages(f.ada, laneTask!.threadId);
    expect(laneMessages.status).toBe(200);
    expect(JSON.stringify(laneMessages.body)).toContain("lane-secret-5786");
    expect((laneMessages.body.messages as Array<{ tool?: { name: string; ok?: boolean; output?: string } }>).find(row => row.tool?.name === "coordinate_bots")?.tool).toMatchObject({ ok: false });
    expect((await f.messages(f.cleo, laneTask!.threadId)).status).toBe(404);
    const ownerLane = await f.messages(f.owner, laneTask!.threadId);
    expect(ownerLane.status).toBe(200);
    expect(JSON.stringify(ownerLane.body)).toContain("lane-secret-5786");
    const target = all.find(bot => bot.id === f.target.id);
    for (const task of target?.tasks ?? []) expect(JSON.stringify((await f.messages(f.cleo, task.threadId)).body)).not.toContain("lane-secret-5786");
  } finally { events.close(); }
}), hostTimeout(120_000));

it("delivers a new member-private handoff and returns only its location to the room", () => withTeam(async f => {
  const mcp = await startFakeHttpMcp({ tools: [{ name: "read_notes" }] });
  try {
    const added = await f.team.as(f.owner, "POST", "/api/mcp/servers", { name: "notes", type: "http", url: mcp.url, headers: {} });
    expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);
    expect((await f.team.as(f.owner, "PATCH", "/api/mcp/servers/notes", { enabled: true })).status).toBe(200);
    expect((await f.team.as(f.owner, "PUT", "/api/team/connection-scopes", { kind: "mcp", id: "notes", scope: "person" })).status).toBe(200);
    expect((await f.team.as(f.ada, "PUT", "/api/team/my-connections/mcp/notes/key", { value: "fixture-key" })).status).toBe(200);
    const result = "private-result-5786";
    f.script([{ name: "coordinate_bots", server: "agents", input: { bot_ids: [f.target.id], thread: "new", message: "Compute private result" } }], { "Brief from @Scout:": result });
    const events = await f.events();
    try {
      const returned = events.until(frame => frame.kind === "message" && frame.threadId === f.room.threadId && frame.message?.roomRequest?.phase === "result", 90_000);
      const sent = await f.team.as(f.ada, "POST", `/api/groups/${f.room.id}/messages`, { text: "@Scout ask Helper", threadId: f.room.threadId });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      await returned;
      const bots = await f.team.as(f.ada, "GET", "/api/bots");
      const target = (bots.body.bots as Array<{ id: string; tasks?: Array<{ threadId: string }> }>).find(bot => bot.id === f.target.id);
      const work = target?.tasks?.find(task => task.threadId !== f.target.mainThreadId)?.threadId;
      expect(work).toBeDefined();
      const hers = await f.messages(f.ada, work!);
      expect(hers.status).toBe(200);
      expect(JSON.stringify(hers.body)).toContain(result);
      expect((await f.messages(f.cleo, work!)).status).toBe(404);
      expect((await f.messages(f.owner, work!)).status).toBe(404);
      const room = await f.messages(f.ada, f.room.threadId);
      expect(JSON.stringify(room.body)).toContain("The result is in Helper's chat with ada@acme.test");
      expect(JSON.stringify(room.body)).not.toContain(result);
    } finally { events.close(); }
  } finally { await mcp.close(); }
}), hostTimeout(180_000));
