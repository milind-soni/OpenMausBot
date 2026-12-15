import { mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";

import { CONVERSATION_SHARES_FILE } from "./host/conversation-shares.ts";
import { TEAM_SLACK_FILE } from "./team-slack.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { ask, label, launchTeamsCloud, messages } from "./testing/msteams-cloud.ts";

let world: Awaited<ReturnType<typeof launchTeamsCloud>>;
let owner: string, writer: string, reader: string;
let scout: { id: string; threadId: string };
const as = (token: string, method: string, path: string, body?: unknown) => world.fx.team!.as(token, method, path, body);
type Bot = { id: string; mainThreadId: string; tasks: { threadId: string; title: string; shared?: boolean; private?: boolean }[] };
const bot = async (token: string) => ((await as(token, "GET", "/api/bots?messages=0")).body.bots as Bot[]).find((item) => item.id === scout.id)!;

beforeAll(async () => {
  world = await launchTeamsCloud("team");
  const team = world.fx.team!;
  owner = (await team.pair({ email: "ada@acme.test", role: "owner" })).token!;
  writer = (await team.pair({ email: "priya@acme.test", role: "member" }, { label })).token!;
  reader = (await team.pair({ email: "tom@acme.test", role: "member" })).token!;
  const created = await as(owner, "POST", "/api/bots", { name: "Scout", visibility: "everyone" });
  expect(created.status).toBe(201);
  scout = created.body.bot;
}, hostTimeout(180_000));
afterAll(async () => { await world?.close(); });

it("discards a new thread if saving its share fails and accepts a retry once", async () => {
  const file = world.data(CONVERSATION_SHARES_FILE);
  const before = (await bot(writer)).tasks.map(task => task.threadId);
  const input = ask("channel", "Any news?", { id: scout.id });
  mkdirSync(file);
  try {
    expect(await as(writer, "POST", messages, input)).toMatchObject({ status: 503, body: { code: "unavailable" } });
    expect((await bot(writer)).tasks.map(task => task.threadId)).toEqual(before);
  } finally {
    rmdirSync(file);
  }
  const retry = await as(writer, "POST", messages, input);
  expect(retry.status).toBe(202);
  await world.finished(input.id);
  expect((await bot(writer)).tasks).toHaveLength(before.length + 1);
  expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toEqual([retry.body.conversationId]);
}, hostTimeout(90_000));

it("shares channel threads with the team without replacing the bot's main chat", async () => {
  for (const named of [true, false]) {
    const input = ask("channel", named ? "Friday plans?" : "Any news?", { id: scout.id });
    const payload = named ? { ...input, msteams: { ...input.msteams, teamName: "Sales", channelName: "General" } } : input;
    const sent = await as(writer, "POST", messages, payload);
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const threadId = sent.body.conversationId;
    expect((await world.finished(input.id)).text).toBe(named ? "Ship on Friday." : "All clear.");
    expect((await as(writer, "POST", messages, payload)).body).toEqual(sent.body);
    const other = await bot(reader);
    expect(other.mainThreadId).toBe(scout.threadId);
    expect(other.tasks.find((item) => item.threadId === threadId)).toMatchObject({
      title: named ? "Teams Sales / General: Friday plans?" : "Teams channel: Any news?", shared: true,
    });
    const shares = JSON.parse(readFileSync(world.data(CONVERSATION_SHARES_FILE), "utf8"));
    expect(shares[threadId]).toMatchObject({ with: "team", from: "slack", app: "msteams" });
    expect(readFileSync(world.data(TEAM_SLACK_FILE), "utf8")).not.toContain("msteams");
    const wrong = await as(writer, "POST", messages, { ...ask("personal", "Private notes"), conversationId: threadId });
    expect(wrong.body.code).toBe("no_such_conversation");
  }
}, hostTimeout(150_000));

it("keeps a member's one-to-one conversation private, even from the owner", async () => {
  const input = ask("personal", "Private notes", { name: "scout" });
  const sent = await as(writer, "POST", messages, input);
  expect(sent.status).toBe(202);
  const threadId = sent.body.conversationId;
  expect((await world.finished(input.id)).text).toBe("Noted.");
  expect((await bot(writer)).tasks.find((item) => item.threadId === threadId)).toMatchObject({ private: true, title: "Teams chat: Private notes" });
  for (const token of [owner, reader]) expect((await as(token, "GET", `/api/threads/${threadId}/messages?limit=50`)).status).toBe(404);
  const wrong = await as(writer, "POST", messages, { ...ask("channel", "Any news?"), conversationId: threadId });
  expect(wrong.body.code).toBe("no_such_conversation");
}, hostTimeout(90_000));

it("refuses private bots in channels and distinguishes invalid v2 messages from bad v1 requests", async () => {
  const created = await as(owner, "POST", "/api/bots", { name: "Vault" });
  const input = ask("channel", "Any news?", { id: created.body.bot.id });
  expect(await as(owner, "POST", messages, input)).toMatchObject({ status: 403, body: { code: "bot_private" } });
  for (const bad of [{ msteams: null }, { audience: "member" }, { msteams: { scope: "channel", teamName: "X".repeat(81) } }])
    expect(await as(writer, "POST", messages, { ...input, ...bad })).toMatchObject({ status: 400, body: { code: "invalid_message" } });
  expect(await as(writer, "POST", messages, { v: 1 })).toMatchObject({ status: 400, body: { code: "bad_request" } });
});
