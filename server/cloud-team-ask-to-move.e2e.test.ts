// A Team Cloud's bots are the team's and move by nobody's word in a chat: no bot there is offered `ask_to_move`, whoever
// asks it, a call to it raises no card, and the routes that answer one aren't there. The engine is the synthetic Claude CLI.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ENGINE = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/calls.json";`;
const PEOPLE = { ada: "admin", eve: "member", dan: "member" } as const;
type Who = keyof typeof PEOPLE;
type Bot = { id: string; threadId: string; name: string };
type Row = { role: string; tool?: { name: string; ok?: boolean; output?: string }; card?: unknown };
const email = (who: Who) => `${who}@acme.test`;

let fx: CloudSendFixture, team: CloudTeamFixture;
const token = {} as Record<Who, string>;
const as = (who: Who, method: string, path: string, body?: unknown) => team.as(token[who], method, path, body);
const ok = async (who: Who, method: string, path: string, body?: unknown) => {
  const answer = await as(who, method, path, body);
  expect(answer.status, `${who} ${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-ask-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-ask", name: "Acme", engine: ENGINE, alone: true } });
  team = fx.team!;
  writeFileSync(join(team.home, "calls.json"), JSON.stringify([{ name: "ask_to_move", server: "agents", input: { to: "my cloud", note: "Finish chapter four." } }]));
  for (const who of Object.keys(PEOPLE) as Who[]) token[who] = (await team.pair({ email: email(who), role: PEOPLE[who] })).token!;
}, hostTimeout(240_000));
afterAll(() => fx?.close());

it("nobody on the team gets a card to move a bot: not an Admin, not who may edit it, not a department's Lead, not its maker", async () => {
  const shared = (await ok("ada", "POST", "/api/bots", { name: "Helpdesk" })).bot as Bot, ledger = (await ok("ada", "POST", "/api/bots", { name: "Ledger" })).bot as Bot;
  const own = (await ok("eve", "POST", "/api/bots", { name: "Eve's own" })).bot as Bot;
  await ok("ada", "PATCH", `/api/bots/${shared.id}/access`, { people: { [email("eve")]: "edit" } });
  await ok("ada", "POST", "/api/sidebar-sections", { name: "Finance", botIds: [ledger.id], people: [{ name: "Dan", email: email("dan"), lead: true }] });
  for (const [who, bot] of [["ada", shared], ["eve", shared], ["dan", ledger], ["eve", own]] as const) {
    const threadId = (await ok(who, "POST", `/api/bots/${bot.id}/tasks`, { title: `${who}'s` })).task.threadId as string;
    await ok(who, "POST", `/api/bots/${bot.id}/messages`, { text: "I'm getting on a plane, move to my cloud.", threadId });
    const rows = async () => (await ok(who, "GET", `/api/threads/${threadId}/messages?limit=200`)).messages as Row[];
    await expect.poll(async () => (await rows()).filter((row) => row.tool?.name === "ask_to_move").map((row) => row.tool!.output), { timeout: hostTimeout(60_000), interval: 150, message: `${who} asks ${bot.name}` }).toEqual(["Unknown tool: ask_to_move"]);
    expect((await rows()).filter((row) => row.card), `${who} asks ${bot.name}`).toEqual([]);
  }
  for (const who of Object.keys(PEOPLE) as Who[]) {
    expect((await as(who, "GET", "/api/move-asks")).status, who).toBeGreaterThanOrEqual(403);
    expect((await as(who, "POST", "/api/move-asks/any", { act: "accept", place: { key: "cloud", kind: "my-cloud", name: "My Cloud" } })).status, who).toBeGreaterThanOrEqual(403);
  }
}, hostTimeout(240_000));
