// What a team's members may do, on a real Team Cloud: Acme's Owner (Olive), an Admin (Ada) and two members (Rui, Marta).
// Every way a member makes a bot, opens one to everyone or adds an app is tried with the rules open and then held to the
// admins, over HTTP and by asking a bot, and again after a restart. The engine is the synthetic Claude CLI.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { startBrokerFake, type BrokerFake } from "./testing/broker-fake.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ENGINE = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/calls.json";
process.env.FAKE_CLAUDE_EXIT_AFTER_TURN = "1";`;
const PEOPLE = {
  olive: { email: "olive@acme.test", role: "owner" as const }, ada: { email: "ada@acme.test", role: "admin" as const },
  rui: { email: "rui@acme.test", role: "member" as const }, marta: { email: "marta@acme.test", role: "member" as const },
};
type Who = keyof typeof PEOPLE;
const OPEN = { makeBots: "everyone", shareWithEveryone: "everyone", connectApps: "everyone" };
const HELD = { makeBots: "admins", shareWithEveryone: "admins", connectApps: "admins" };
const NO_BOTS = { error: "Only admins of Acme can make bots. Ask Ada to make one for you.", code: "team_rule", rule: "makeBots" };
const NOT_EVERYONE = { error: "Only admins of Acme can share a bot with everyone. Ask Ada to share it.", code: "team_rule", rule: "shareWithEveryone" };

let fx: CloudSendFixture, team: CloudTeamFixture, broker: BrokerFake;
const token = {} as Record<Who, string>;
const as = (who: Who, method: string, path: string, body?: unknown) => team.as(token[who], method, path, body);
const pairAll = async () => { for (const who of ["olive", "rui", "marta", "ada"] as const) token[who] = (await team.pair(PEOPLE[who])).token!; };

type Bot = { id: string; name: string; access?: { everyone: string } };
const names = async () => ((await as("olive", "GET", "/api/bots?messages=0")).body.bots as Bot[]).map((bot) => bot.name);
const made = async (who: Who, body: Record<string, unknown>): Promise<Bot> => {
  const answer = await as(who, "POST", "/api/bots", body);
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body.bot;
};
const share = (who: Who, bot: Bot, everyone: string, people: Record<string, string> = {}) => as(who, "PUT", `/api/bots/${bot.id}/access`, { everyone, people });
const chat = async (who: Who, bot: Bot): Promise<string> => {
  const made = await as(who, "POST", `/api/bots/${bot.id}/tasks`, { title: `${who} and ${bot.name}` });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.task.threadId;
};
/** One turn that makes these tool calls, and the whole conversation after it. */
async function ask(who: Who, bot: Bot, threadId: string, text: string, calls: unknown[]): Promise<string> {
  writeFileSync(join(team.home, "calls.json"), JSON.stringify(calls));
  const read = async () => (await as(who, "GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as unknown[];
  const before = (await read()).length;
  const sent = await as(who, "POST", `/api/bots/${bot.id}/messages`, { text, threadId });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await expect.poll(async () => (await read()).length >= before + 2 && ((await as("olive", "GET", "/api/bots")).body.bots as Array<{ activity?: string; busy?: boolean }>).every((each) => each.activity !== "working" && !each.busy),
    { timeout: 60_000, interval: 100 }).toBe(true);
  writeFileSync(join(team.home, "calls.json"), "[]");
  return JSON.stringify(await read());
}
const makeBot = (name: string) => [{ name: "create_bot", server: "agents", input: { name, role: "Researcher", instructions: "Find things out." } }];
const connect = (app: string) => [{ name: "COMPOSIO_MANAGE_CONNECTIONS", server: "composio", input: { toolkits: [app] } }];
const scopes = () => JSON.parse(readFileSync(join(team.home, ".openmausbot", "team-connection-scopes.json"), "utf8")) as { apps: Record<string, string> };

let chief: Bot, ruis: Bot, opened: Bot, ruiChat = "", adaChat = "";

beforeAll(async () => {
  broker = await startBrokerFake();
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-rules-${randomBytes(8).toString("hex")}`, broker, team: { id: "team-acme-rules", name: "Acme", engine: ENGINE } });
  team = fx.team!;
  writeFileSync(join(team.home, "calls.json"), "[]");
  await pairAll();
  chief = await made("ada", { name: "Clive", visibility: { people: [PEOPLE.rui.email] } });
  const led = await as("ada", "PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true });
  expect(led.status, JSON.stringify(led.body)).toBe(200);
  [ruiChat, adaChat] = [await chat("rui", chief), await chat("ada", chief)];
}, hostTimeout(240_000));

afterAll(async () => { await fx?.close(); await broker?.close(); }, hostTimeout(60_000));

describe("before an admin changes anything", () => {
  it("everyone on the team reads that everything is allowed, and it is", async () => {
    for (const who of ["olive", "ada", "rui"] as const) {
      expect((await as(who, "GET", "/api/team/rules")).body, who).toEqual(OPEN);
      expect((await as(who, "GET", "/api/config")).body.teamRules, who).toEqual(OPEN);
    }
    [ruis, opened] = [await made("rui", { name: "Notes" }), await made("rui", { name: "Lunch" })];
    expect((await share("rui", opened, "chat")).status).toBe(200);
    expect(await ask("rui", chief, ruiChat, "Make me a scout", makeBot("Scout"))).not.toContain("Only admins of Acme");
    expect(await ask("rui", chief, ruiChat, "Connect Slack", connect("slack"))).toContain("Connect your Slack here");
    expect(scopes().apps).toHaveProperty("slack");
  }, hostTimeout(150_000));

  it("only an admin changes a rule, one at a time or together, and nothing else is taken", async () => {
    expect((await as("rui", "PUT", "/api/team/rules", { makeBots: "admins" })).status).toBe(403);
    expect((await as("ada", "PUT", "/api/team/rules", { makeBots: "nobody" })).status).toBe(400);
    expect((await as("ada", "PUT", "/api/team/rules", {})).status).toBe(400);
    expect((await as("ada", "GET", "/api/team/rules")).body).toEqual(OPEN);

    const stream = await fetch(`${team.base}/api/events`, { headers: { authorization: `Bearer ${token.rui}` } });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await as("ada", "PUT", "/api/team/rules", { makeBots: "admins" })).body).toEqual({ ...OPEN, makeBots: "admins" });
    let seen = "";
    while (!seen.includes('"teamRules":{"makeBots":"admins"')) { const next = await reader.read(); if (next.done) break; seen += next.value; }
    await reader.cancel();
    expect(seen, "an open page is told").toContain('"teamRules":{"makeBots":"admins"');

    expect((await as("olive", "PUT", "/api/team/rules", { shareWithEveryone: "admins", connectApps: "admins" })).body).toEqual(HELD);
    expect((await as("rui", "GET", "/api/config")).body.teamRules).toEqual(HELD);
    const rows = ((await as("ada", "GET", "/api/admin-activity?what=config")).body.entries as Array<Record<string, any>>).filter((row) => JSON.stringify(row).includes("rules.update"));
    expect(rows, JSON.stringify(rows)).toHaveLength(3);
    expect(JSON.stringify(rows)).toMatch(/makeBots/);
    expect((await as("rui", "GET", "/api/admin-activity")).status).toBe(403);
  }, hostTimeout(60_000));
});

/** Every door, held to the admins. */
async function heldToAdmins(): Promise<void> {
  const before = (await names()).length;
  for (const body of [{ name: "Sly" }, { name: "Copy", soul: "A copy." }]) expect(await as("rui", "POST", "/api/bots", body)).toMatchObject({ status: 403, body: NO_BOTS });
  expect(await as("rui", "POST", "/api/team-move-in", { v: 1, bot: { id: "atlas-0001", name: "Atlas" }, label: "Rui" })).toMatchObject({ status: 403, body: NO_BOTS });
  expect((await as("rui", "POST", "/api/teams/import", {})).status).toBe(403);
  expect((await as("rui", "POST", "/api/share/import", { url: "https://github.com/acme/templates" })).status).toBe(403);
  expect(await ask("rui", chief, ruiChat, "Make me a runner", makeBot("Runner"))).toContain(NO_BOTS.error);
  const link = "https://github.com/acme/templates/tree/main/reporter";
  expect(await ask("rui", chief, ruiChat, `Import ${link}`, [{ name: "share", server: "agents", input: { action: "import", url: link } }])).toContain(NO_BOTS.error);
  expect((await names()).length, "nothing was made").toBe(before);

  expect(await share("rui", ruis, "chat")).toMatchObject({ status: 403, body: NOT_EVERYONE });
  expect((await share("rui", ruis, "none", { [PEOPLE.marta.email]: "chat" })).status, "a named person").toBe(200);
  expect(await share("rui", opened, "edit")).toMatchObject({ status: 403, body: NOT_EVERYONE });

  const add = "Only admins of Acme can add new apps. Ask Ada to add";
  expect(await as("marta", "POST", "/api/team/my-connections/apps/slack/connect", {})).toMatchObject({ status: 403, body: { error: `${add} Slack.`, code: "team_rule", rule: "connectApps" } });
  expect((await as("marta", "GET", "/api/team/my-connections")).body.apps.map((app: { slug: string }) => app.slug)).not.toContain("slack");
  expect(await ask("rui", chief, ruiChat, "Connect Linear", connect("linear"))).toContain(`${add} Linear.`);
  expect(scopes().apps).not.toHaveProperty("linear");
}

describe("with every rule held to the admins", () => {
  it("a member makes no bot, opens none to everyone and adds no app, whichever way they ask", heldToAdmins, hostTimeout(240_000));

  it("what was shared or connected stays, and its owner may still narrow it", async () => {
    expect(((await as("marta", "GET", "/api/bots?messages=0")).body.bots as Bot[]).some((bot) => bot.id === opened.id)).toBe(true);
    expect((await share("rui", opened, "chat", { [PEOPLE.marta.email]: "edit" })).status, "still everyone's").toBe(200);
    expect((await share("rui", opened, "none")).status).toBe(200);
    expect(await share("rui", opened, "chat")).toMatchObject({ status: 403, body: NOT_EVERYONE });
  });

  it("an app an admin set to each person's own is a member's to sign in to", async () => {
    expect((await as("ada", "PUT", "/api/team/connection-scopes", { kind: "app", id: "gmail", scope: "person" })).status).toBe(200);
    const started = await as("rui", "POST", "/api/team/my-connections/apps/gmail/connect", {});
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    // The same choice for the app a member had asked for opens it too.
    expect((await as("ada", "PUT", "/api/team/connection-scopes", { kind: "app", id: "slack", scope: "person" })).status).toBe(200);
    expect((await as("marta", "POST", "/api/team/my-connections/apps/slack/connect", {})).status).toBe(200);
    expect((await as("ada", "PUT", "/api/team/connection-scopes", { kind: "app", id: "slack", scope: "team" })).status).toBe(200);
  }, hostTimeout(60_000));

  it("the Owner and Admins do all of it", async () => {
    const desk = await made("ada", { name: "Desk" });
    expect((await share("olive", desk, "chat")).status).toBe(200);
    expect((await share("ada", ruis, "chat")).status, "a member's bot, too").toBe(200);
    expect((await share("ada", ruis, "none")).status).toBe(200);
    expect(await ask("ada", chief, adaChat, "Make a scribe", makeBot("Scribe"))).not.toContain("Only admins of Acme");
    expect(await ask("ada", chief, adaChat, "Connect Linear", connect("linear"))).toContain("Connect your Linear here");
    expect((await as("ada", "POST", "/api/team/my-connections/apps/linear/connect", {})).status).toBe(200);
  }, hostTimeout(150_000));

  it("all of it holds after a restart", async () => {
    // Slack is the team's now and Linear an admin's own ask: neither is a member's to add.
    await team.relaunch();
    await pairAll();
    expect((await as("rui", "GET", "/api/team/rules")).body).toEqual(HELD);
    expect(await as("rui", "POST", "/api/bots", { name: "Sly" })).toMatchObject({ status: 403, body: NO_BOTS });
    expect(await share("rui", ruis, "chat")).toMatchObject({ status: 403, body: NOT_EVERYONE });
    expect(await as("marta", "POST", "/api/team/my-connections/apps/linear/connect", {})).toMatchObject({ status: 403, body: { rule: "connectApps" } });
    expect(await ask("rui", chief, ruiChat, "Make me one more", makeBot("Rui again"))).toContain(NO_BOTS.error);
    expect((await as("ada", "PUT", "/api/team/rules", OPEN)).body).toEqual(OPEN);
    expect((await share("rui", await made("rui", { name: "Later" }), "chat")).status, "and is lifted at once").toBe(200);
  }, hostTimeout(180_000));
});

describe("anywhere but on a team", () => {
  it("has no rules, and the page is told of none", async () => {
    for (const place of [fx.local, fx.onCloud]) {
      expect((await place("GET", "/api/team/rules")).status).toBe(404);
      expect((await place("PUT", "/api/team/rules", { makeBots: "admins" })).status).toBe(404);
      expect((await place("GET", "/api/config")).body).not.toHaveProperty("teamRules");
    }
  });
});
