import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { personKey } from "./person-key.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const OWNER = { email: "olive@acme.test", role: "owner" as const };
const ADMIN = { email: "ari@acme.test", role: "admin" as const };
const BOB = { email: "bob@acme.test", role: "member" as const };
const ENGINE = `import { readFileSync as readToolCalls } from "node:fs";
try { process.env.FAKE_CLAUDE_TOOL_CALLS = readToolCalls(process.env.FAKE_CLAUDE_FIXTURE_DIR + "/tool-calls.json", "utf8"); } catch {}`;

let fx: CloudSendFixture, team: CloudTeamFixture;
let owner = "", admin = "", bob = "";
let bot: { id: string }, room: { id: string; threadId: string };

const until = async (done: () => Promise<boolean> | boolean) => {
  await expect.poll(done, { timeout: 30_000, interval: 50 }).toBe(true);
};
const tasks = async (token: string) => {
  const listed = await team.as(token, "GET", "/api/bots?messages=0");
  return (listed.body.bots as any[]).find((entry) => entry.id === bot.id)?.tasks as any[] | undefined;
};
const messages = (token: string, threadId: string) => team.as(token, "GET", `/api/threads/${threadId}/messages?limit=200`);

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-fork-1", name: "Acme", engine: ENGINE } });
  team = fx.team!;
  owner = (await team.pair(OWNER)).token!;
  admin = (await team.pair(ADMIN)).token!;
  bob = (await team.pair(BOB)).token!;
  const created = await team.as(owner, "POST", "/api/bots", { name: "Scout", visibility: "everyone" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  bot = created.body.bot;
  const made = await team.as(owner, "POST", "/api/groups", { name: "Launch", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  room = made.body.group;
}, hostTimeout(120_000));

afterAll(async () => {
  await fx?.close();
});

it("pins a room context fork to Bob alone and leaves no receipt in the shared room", async () => {
  const toolCalls = join(team.home, "tool-calls.json");
  writeFileSync(toolCalls, JSON.stringify([{ name: "start_thread", server: "agents", input: {
    title: "Bob's private continuation", message: "Continue the launch decision.", carry_context: "recent", context_messages: 5, private: true, autorun: false,
  } }]));
  try {
    const sent = await team.as(bob, "POST", `/api/groups/${room.id}/messages`, { text: "@Scout PRIVATE-FORK api_key=abcd1234efgh" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await until(async () => Boolean((await tasks(bob))?.some((task) => task.title === "Bob's private continuation")));
    const fork = (await tasks(bob))!.find((task) => task.title === "Bob's private continuation");
    expect(fork).toMatchObject({ private: true, busy: false });
    for (const token of [owner, admin]) {
      expect((await tasks(token))?.some((task) => task.threadId === fork.threadId)).toBe(false);
      expect((await messages(token, fork.threadId)).status).toBe(404);
    }
    const opening = (await messages(bob, fork.threadId)).body.messages.find((line: any) => line.role === "user");
    expect(opening.peerAsk).toMatchObject({ botId: bot.id });
    expect(opening.text).toContain("<forked-context");
    expect(opening.text).toContain("PRIVATE-FORK");
    expect(opening.text).not.toContain("abcd1234efgh");
    const roomRows = (await messages(owner, room.threadId)).body.messages as any[];
    expect(roomRows.some((line) => line.threadRef?.threadId === fork.threadId)).toBe(false);
    const starters = JSON.parse(readFileSync(join(team.home, ".openmausbot", "thread-starters.json"), "utf8"));
    expect(starters[fork.threadId]).toBe(personKey({ id: "", email: BOB.email }));
  } finally {
    rmSync(toolCalls, { force: true });
  }
}, hostTimeout(90_000));
