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
process.env.FAKE_CLAUDE_MARKER_REPLIES = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/replies.json";
process.env.FAKE_CLAUDE_RELEASE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/release";`;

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

it("does not send restricted room standing work into a team thread", () => withTeam(async f => {
  const marker = "standing-secret-5786";
  f.script([{ name: "coordinate_bots", server: "agents", input: { bot_ids: [f.target.id], message: marker } }]);
  const events = await f.events();
  try {
    const ended = events.until(frame => (frame.kind === "message" || frame.kind === "message.patch") && frame.threadId === f.room.threadId && frame.message?.turnTerminal === true, 60_000);
    expect((await f.team.as(f.ada, "POST", `/api/groups/${f.room.id}/messages`, { text: "@Scout assign standing work", threadId: f.room.threadId })).status).toBe(202);
    await ended;
    const bots = await f.team.as(f.cleo, "GET", "/api/bots");
    const target = (bots.body.bots as Array<{ id: string; tasks?: Array<{ threadId: string }> }>).find(bot => bot.id === f.target.id);
    for (const task of target?.tasks ?? []) expect(JSON.stringify((await f.messages(f.cleo, task.threadId)).body)).not.toContain(marker);
  } finally { events.close(); }
}), hostTimeout(120_000));

it("does not send restricted room self work into a team thread", () => withTeam(async f => {
  const marker = "self-secret-5786";
  f.script([{ name: "start_thread", server: "agents", input: { title: "Side work", message: marker } }]);
  const events = await f.events();
  try {
    const ended = events.until(frame => (frame.kind === "message" || frame.kind === "message.patch") && frame.threadId === f.room.threadId && frame.message?.turnTerminal === true, 60_000);
    expect((await f.team.as(f.ada, "POST", `/api/groups/${f.room.id}/messages`, { text: "@Scout start side work", threadId: f.room.threadId })).status).toBe(202);
    await ended;
    const bots = await f.team.as(f.cleo, "GET", "/api/bots");
    const sender = (bots.body.bots as Array<{ id: string; tasks?: Array<{ threadId: string }> }>).find(bot => bot.id === f.sender.id);
    for (const task of sender?.tasks ?? []) expect(JSON.stringify((await f.messages(f.cleo, task.threadId)).body)).not.toContain(marker);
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
    // The shared wait above settles on whichever lane's nested call refused first; this lane's own row must settle too.
    await expect.poll(async () => {
      const laneMessages = await f.messages(f.ada, laneTask!.threadId);
      if (laneMessages.status !== 200) return undefined;
      return (laneMessages.body.messages as Array<{ tool?: { name: string; ok?: boolean } }>).find(row => row.tool?.name === "coordinate_bots")?.tool?.ok;
    }, { timeout: 30_000 }).toBe(false);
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

it("refuses a lane posting into another restricted room's lane", () => withTeam(async f => {
  const worker = await f.team.as(f.owner, "POST", "/api/bots", { name: "DestinationWorker", visibility: "everyone" });
  const parallel = await f.team.as(f.owner, "POST", "/api/bots", { name: "ParallelWorker", visibility: "everyone" });
  const narrower = await f.team.as(f.owner, "POST", "/api/bots", { name: "NarrowMember", visibility: "everyone" });
  expect(worker.status).toBe(201);
  expect(parallel.status).toBe(201);
  expect(narrower.status).toBe(201);
  // A room's floor narrows to the narrowest member it ever had and stays there, so a member shared with Cleo alone
  // restricts the room even after it leaves; the coordinate targets themselves stay shared with Scout.
  const second = await f.team.as(f.owner, "POST", "/api/groups", { name: "Other private room", memberIds: [f.sender.id, worker.body.bot.id, parallel.body.bot.id, narrower.body.bot.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
  expect(second.status).toBe(201);
  const otherRoom = second.body.group as { id: string; threadId: string };
  expect((await f.team.as(f.owner, "PATCH", `/api/bots/${narrower.body.bot.id}`, { visibility: { people: [CLEO.email] } })).status).toBe(200);
  expect((await f.team.as(f.owner, "PATCH", `/api/groups/${otherRoom.id}`, { memberIds: [f.sender.id, worker.body.bot.id, parallel.body.bot.id] })).status).toBe(200);
  expect((await f.messages(f.ada, otherRoom.threadId)).status).toBe(404);
  const ownerEvents = await openSse(`${f.team.base}/api/events`, { ...f.fx.edge, authorization: `Bearer ${f.owner}` });
  f.script([{ name: "coordinate_bots", server: "agents", input: { bot_ids: [worker.body.bot.id, parallel.body.bot.id], message: "Create destination lanes" } }]);
  const events = await f.events();
  try {
    const snap = async (label: string) => { // TEMP DEBUG: diagnosis, revert after
      let dump: string;
      try {
        const allBots = await f.team.as(f.owner, "GET", "/api/bots");
        const lanes: unknown[] = [];
        for (const bot of (allBots.body?.bots ?? []) as Array<{ id: string; name?: string; tasks?: Array<{ threadId: string; openedBy?: { roomLane?: boolean } }> }>) {
          for (const task of bot.tasks ?? []) {
            if (!task.openedBy?.roomLane) continue;
            lanes.push({ bot: bot.name ?? bot.id, threadId: task.threadId, messages: await f.messages(f.owner, task.threadId).catch((e: unknown) => ({ status: String(e) })) });
          }
        }
        dump = JSON.stringify({ at: new Date().toISOString(), lanes, room: await f.messages(f.owner, f.room.threadId).catch((e: unknown) => ({ status: String(e) })), otherRoom: await f.messages(f.owner, otherRoom.threadId).catch((e: unknown) => ({ status: String(e) })) }, null, 1);
      } catch (debugError) { dump = String(debugError); }
      try { writeFileSync(join(f.team.home, `omb-5786-lane-dump-${label}.json`), dump); } catch {}
    };
    const done = ownerEvents.until(frame => frame.kind === "message" && frame.threadId === otherRoom.threadId && frame.message?.roomRequest?.phase === "result" && JSON.stringify(frame.message).includes(worker.body.bot.id), 60_000).catch(async (error: unknown) => { await snap("done"); throw error; });
    expect((await f.team.as(f.owner, "POST", `/api/groups/${otherRoom.id}/messages`, { text: "@Scout create destination lanes", threadId: otherRoom.threadId })).status).toBe(202);
    await done;
    const bots = await f.team.as(f.owner, "GET", "/api/bots");
    const tasks = (bots.body.bots as Array<{ id: string; tasks?: Array<{ threadId: string; openedBy?: { roomLane?: boolean } }> }>).find(bot => bot.id === worker.body.bot.id)?.tasks ?? [];
    const destination = tasks.find(task => task.openedBy?.roomLane);
    expect(destination).toBeDefined();
    const before = await f.messages(f.owner, destination!.threadId);
    expect(before.status).toBe(200);
    expect((await f.team.as(f.owner, "PATCH", `/api/groups/${f.room.id}`, { memberIds: [f.sender.id, parallel.body.bot.id, f.target.id] })).status).toBe(200);
    writeFileSync(join(f.team.home, "calls.json"), JSON.stringify({
      "cross-room-lane": [{ name: "post_to_thread", server: "agents", input: { thread_id: destination!.threadId, message: "cross-room-secret-5786" } }],
      "start-source-lanes": [{ name: "coordinate_bots", server: "agents", input: { bot_ids: [parallel.body.bot.id, f.target.id], message: "cross-room-lane" } }],
    }));
    const refused = events.until(frame => frame.kind === "message.patch" && frame.message?.tool?.name === "post_to_thread" && frame.message.tool.ok === false && JSON.stringify(frame.message.tool.input).includes("cross-room-secret-5786"), 60_000).catch(async (error: unknown) => { await snap("refused"); throw error; }); // TEMP DEBUG: diagnosis, revert after
    expect((await f.team.as(f.ada, "POST", `/api/groups/${f.room.id}/messages`, { text: "@Scout start-source-lanes", threadId: f.room.threadId })).status).toBe(202);
    await refused;
    const after = await f.messages(f.owner, destination!.threadId);
    expect(after.status).toBe(200);
    expect(after.body.messages.map((row: { id: string }) => row.id)).toEqual(before.body.messages.map((row: { id: string }) => row.id));
    expect(JSON.stringify(after.body)).not.toContain("cross-room-secret-5786");
  } finally { events.close(); ownerEvents.close(); }
}), hostTimeout(180_000));

it("keeps a retained lane's post from reaching another room's lane after its room is deleted", () => withTeam(async f => {
  const lane = await f.team.as(f.owner, "POST", "/api/bots", { name: "DeletedLaneSender", visibility: "everyone" });
  const far = await f.team.as(f.owner, "POST", "/api/bots", { name: "OtherRoomLaneHolder", visibility: "everyone" });
  const spare = await f.team.as(f.owner, "POST", "/api/bots", { name: "DeletedRoomSpare", visibility: "everyone" });
  const farSpare = await f.team.as(f.owner, "POST", "/api/bots", { name: "OtherRoomSpare", visibility: "everyone" });
  const narrower = await f.team.as(f.owner, "POST", "/api/bots", { name: "DeletedRoomNarrower", visibility: "everyone" });
  expect(lane.status).toBe(201);
  expect(far.status).toBe(201);
  expect(spare.status).toBe(201);
  expect(farSpare.status).toBe(201);
  expect(narrower.status).toBe(201);
  expect((await f.team.as(f.owner, "PATCH", `/api/groups/${f.room.id}`, { memberIds: [f.sender.id, lane.body.bot.id, spare.body.bot.id] })).status).toBe(200);
  const second = await f.team.as(f.owner, "POST", "/api/groups", { name: "Deleted test second room", memberIds: [f.sender.id, far.body.bot.id, farSpare.body.bot.id, narrower.body.bot.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
  expect(second.status, JSON.stringify(second.body)).toBe(201);
  const otherRoom = second.body.group as { id: string; threadId: string };
  expect((await f.team.as(f.owner, "PATCH", `/api/bots/${narrower.body.bot.id}`, { visibility: { people: [CLEO.email] } })).status).toBe(200);
  expect((await f.team.as(f.owner, "PATCH", `/api/groups/${otherRoom.id}`, { memberIds: [f.sender.id, far.body.bot.id, farSpare.body.bot.id] })).status).toBe(200);
  const ownerEvents = await openSse(`${f.team.base}/api/events`, { ...f.fx.edge, authorization: `Bearer ${f.owner}` });
  const laneTaskOf = async (botId: string) => {
    const bots = await f.team.as(f.owner, "GET", "/api/bots");
    return ((bots.body.bots as Array<{ id: string; tasks?: Array<{ threadId: string; busy?: boolean; openedBy?: { roomLane?: boolean } }> }>).find(bot => bot.id === botId)?.tasks ?? []).find(task => task.openedBy?.roomLane);
  };
  try {
    writeFileSync(join(f.team.home, "calls.json"), JSON.stringify({
      "start-source-lane": [{ name: "coordinate_bots", server: "agents", input: { bot_ids: [lane.body.bot.id, spare.body.bot.id], message: "Hold source work" } }],
      "start-far-lane": [{ name: "coordinate_bots", server: "agents", input: { bot_ids: [far.body.bot.id, farSpare.body.bot.id], message: "Hold far work" } }],
    }));
    expect((await f.team.as(f.ada, "POST", `/api/groups/${f.room.id}/messages`, { text: "@Scout start-source-lane", threadId: f.room.threadId })).status).toBe(202);
    const laneTask = await expect.poll(() => laneTaskOf(lane.body.bot.id), { timeout: 60_000 }).toBeDefined().then(() => laneTaskOf(lane.body.bot.id));
    expect(laneTask).toBeDefined();
    expect((await f.team.as(f.owner, "POST", `/api/groups/${otherRoom.id}/messages`, { text: "@Scout start-far-lane", threadId: otherRoom.threadId })).status).toBe(202);
    const farTask = await expect.poll(() => laneTaskOf(far.body.bot.id), { timeout: 60_000 }).toBeDefined().then(() => laneTaskOf(far.body.bot.id));
    expect(farTask).toBeDefined();
    await expect.poll(async () => (await laneTaskOf(lane.body.bot.id))?.busy, { timeout: 60_000 }).toBe(false);
    await expect.poll(async () => (await laneTaskOf(far.body.bot.id))?.busy, { timeout: 60_000 }).toBe(false);
    await expect.poll(async () => (await f.team.as(f.owner, "DELETE", `/api/groups/${f.room.id}`)).status, { timeout: 60_000 }).toBe(200);
    writeFileSync(join(f.team.home, "calls.json"), JSON.stringify({
      "post-across-lane": [{ name: "post_to_thread", server: "agents", input: { thread_id: farTask!.threadId, message: "deleted-room-cross-lane-secret" } }],
    }));
    const posted = ownerEvents.until(frame => frame.kind === "message.patch" && frame.threadId === laneTask!.threadId && frame.message?.tool?.name === "post_to_thread" && typeof frame.message.tool.ok === "boolean", 60_000);
    expect((await f.team.as(f.owner, "POST", `/api/bots/${lane.body.bot.id}/messages`, { text: "post-across-lane", threadId: laneTask!.threadId })).status).toBe(202);
    expect((await posted).message.tool.ok).toBe(false);
    expect(JSON.stringify((await f.messages(f.owner, farTask!.threadId)).body)).not.toContain("deleted-room-cross-lane-secret");
  } finally { ownerEvents.close(); }
}), hostTimeout(180_000));

it("keeps work in a retained lane private after its room is deleted", () => withTeam(async f => {
  const lane = await f.team.as(f.owner, "POST", "/api/bots", { name: "RetainedLane", visibility: "everyone" });
  const other = await f.team.as(f.owner, "POST", "/api/bots", { name: "ParallelLane", visibility: "everyone" });
  expect(lane.status).toBe(201);
  expect(other.status).toBe(201);
  expect((await f.team.as(f.owner, "PATCH", `/api/groups/${f.room.id}`, { memberIds: [f.sender.id, lane.body.bot.id, other.body.bot.id] })).status).toBe(200);
  writeFileSync(join(f.team.home, "calls.json"), JSON.stringify({
    "create-retained-lanes": [{ name: "coordinate_bots", server: "agents", input: { bot_ids: [lane.body.bot.id, other.body.bot.id], message: "Do room work" } }],
    "continue-retained-lane": [
      { name: "fixture_pause", input: {}, hold: true },
      { name: "coordinate_bots", server: "agents", input: { bot_ids: [f.target.id], thread: "new", message: "deleted-room-coordinate-secret" } },
      { name: "start_thread", server: "agents", input: { title: "Side work", message: "deleted-room-self-secret" } },
    ],
  }));
  const events = await f.events();
  try {
    const roomDone = events.until(frame => (frame.kind === "message" || frame.kind === "message.patch") && frame.threadId === f.room.threadId && frame.message?.turnTerminal === true, 60_000);
    expect((await f.team.as(f.ada, "POST", `/api/groups/${f.room.id}/messages`, { text: "@Scout create-retained-lanes", threadId: f.room.threadId })).status).toBe(202);
    await roomDone;
    const bots = await f.team.as(f.owner, "GET", "/api/bots");
    const all = bots.body.bots as Array<{ id: string; tasks?: Array<{ threadId: string; openedBy?: { roomLane?: boolean } }> }>;
    const laneTask = all.find(bot => bot.id === lane.body.bot.id)?.tasks?.find(task => task.openedBy?.roomLane);
    expect(laneTask).toBeDefined();
    const ownerEvents = await openSse(`${f.team.base}/api/events`, { ...f.fx.edge, authorization: `Bearer ${f.owner}` });
    try {
      const paused = ownerEvents.until(frame => frame.threadId === laneTask!.threadId && frame.message?.tool?.name === "fixture_pause", 60_000);
      expect((await f.team.as(f.owner, "POST", `/api/bots/${lane.body.bot.id}/messages`, { text: "continue-retained-lane", threadId: laneTask!.threadId })).status).toBe(202);
      await paused;
      // The lane engine idle-exits a moment after the pause row appears; the room stays "working" until then.
      await expect.poll(async () => (await f.team.as(f.owner, "DELETE", `/api/groups/${f.room.id}`)).status, { timeout: 30_000 }).toBe(200);
      expect((await f.messages(f.owner, laneTask!.threadId)).status).toBe(200);
      expect((await f.messages(f.cleo, laneTask!.threadId)).status).toBe(404);
      const results = ["coordinate_bots", "start_thread"].map(name => ownerEvents.until(frame => frame.kind === "message.patch" && frame.threadId === laneTask!.threadId && frame.message?.tool?.name === name && typeof frame.message.tool.ok === "boolean", 60_000));
      writeFileSync(join(f.team.home, "release"), "release");
      expect((await Promise.all(results)).map(frame => frame.message.tool.ok)).toEqual([false, false]);
    } finally { ownerEvents.close(); }
    const after = await f.team.as(f.cleo, "GET", "/api/bots");
    for (const bot of after.body.bots as Array<{ id: string; tasks?: Array<{ threadId: string }> }>) {
      if (bot.id !== lane.body.bot.id && bot.id !== f.target.id) continue;
      for (const task of bot.tasks ?? []) {
        const text = JSON.stringify((await f.messages(f.cleo, task.threadId)).body);
        expect(text).not.toContain("deleted-room-coordinate-secret");
        expect(text).not.toContain("deleted-room-self-secret");
      }
    }
    const laneMessages = await f.messages(f.owner, laneTask!.threadId);
    const tools = (laneMessages.body.messages as Array<{ tool?: { name: string; ok?: boolean } }>).filter(row => row.tool?.name === "coordinate_bots" || row.tool?.name === "start_thread");
    expect(tools.slice(-2).map(row => row.tool?.ok)).toEqual([false, false]);
  } finally { events.close(); }
}), hostTimeout(180_000));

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
