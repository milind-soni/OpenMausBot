// A Team Cloud's role tiers, from a stand-in admin portal's signed rules: a member in a tier uses and connects only its
// apps, through the team's connections and their own alike; owners and admins are never held to one; a member the rules
// don't name gets the default tier when there is one; a tier the rules don't define allows nothing; and lifting the
// rules lifts it with no restart. Disposable homes, the fake connected-apps service and a synthetic Claude CLI.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { TEAM_POLICY_SUPPORTS, teamPolicyFingerprint } from "./cloud-team-policy.ts";
import { startBrokerFake, type BrokerFake } from "./testing/broker-fake.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const OWNER = { email: "olive@acme.test", role: "owner" as const };
const ADA = { email: "ada@acme.test", role: "member" as const };
const CLEO = { email: "cleo@acme.test", role: "member" as const };
const ENGINE = `process.env.FAKE_CLAUDE_DUMP = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/dump.json";
process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/tool-calls.json";`;

const portal = { answer: { policy: null } as unknown, version: 0, loaded: null as string | null, supports: [] as string[] };
let adminServer: Server, broker: BrokerFake, fx: CloudSendFixture, team: CloudTeamFixture;
let owner = "", ada = "", cleo = "", teamUser = "";
let bot: { id: string };

async function rules(limits: Record<string, unknown> | null) {
  const document = limits && { schema: 1, limits };
  portal.answer = { policy: document && { version: ++portal.version, fingerprint: teamPolicyFingerprint(document), document } };
  expect((await team.signed("POST", "/api/cloud/team/policy-changed", {})).status).toBe(200);
  await expect.poll(() => portal.loaded, { timeout: 15_000, interval: 50 }).toBe(document ? teamPolicyFingerprint(document) : null);
}
const call = (tool: string, server = "composio") => ({ name: "COMPOSIO_MULTI_EXECUTE_TOOL", server, input: { tools: [{ tool_slug: tool, arguments: {} }] } });
const callsBy = (user: string) => broker.mcpCalls.filter((entry) => entry.method === "tools/call" && entry.user === user).length;
const idle = async (token: string) => ((await team.as(token, "GET", "/api/bots")).body.bots as Array<{ activity?: string; busy?: boolean }>).every((one) => one.activity !== "working" && !one.busy);
/** One turn of `token`'s in a chat of their own that runs `calls`; what the chat then says. */
async function turn(token: string, calls: unknown[]): Promise<string> {
  writeFileSync(join(team.home, "tool-calls.json"), JSON.stringify(calls));
  rmSync(join(team.home, "dump.json"), { force: true });
  const thread = await team.as(token, "POST", `/api/bots/${bot.id}/tasks`, { title: "Tiers" });
  expect(thread.status, JSON.stringify(thread.body)).toBe(201);
  const threadId = thread.body.task.threadId as string;
  expect((await team.as(token, "POST", `/api/bots/${bot.id}/messages`, { text: "Go.", threadId })).status).toBe(202);
  const said = async () => JSON.stringify((await team.as(token, "GET", `/api/threads/${threadId}/messages?limit=200`)).body);
  await expect.poll(async () => existsSync(join(team.home, "dump.json")) && await idle(token) && (await said()).includes("COMPOSIO_MULTI_EXECUTE_TOOL"), { timeout: 60_000, interval: 150 }).toBe(true);
  return said();
}
const TIERS = { list: [{ id: "junior", name: "Junior", apps: ["slack"] }], people: { [ADA.email]: "junior" } };

beforeAll(async () => {
  adminServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const report = JSON.parse(body || "{}") as { loaded?: { fingerprint: string } | null; supports?: string[] };
      portal.loaded = report.loaded?.fingerprint ?? null;
      portal.supports = report.supports ?? [];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(portal.answer));
    });
  });
  await new Promise<void>((resolve) => adminServer.listen(0, "127.0.0.1", resolve));
  broker = await startBrokerFake();
  fx = await launchCloudSendFixture({ onePasswordToken: "ops_fake-tiers", broker, team: { id: "team-acme-tiers", name: "Acme", engine: ENGINE,
    env: { OMB_BOT_BOX: "0", FIXTURE_ADMIN_STAND_IN: `http://127.0.0.1:${(adminServer.address() as AddressInfo).port}` } } });
  team = fx.team!;
  owner = (await team.pair(OWNER)).token!;
  ada = (await team.pair(ADA)).token!;
  cleo = (await team.pair(CLEO)).token!;
  teamUser = broker.userFor(broker.installationIds().filter((id) => id !== fx.desktopInstallation?.id && broker.actingUser(id) === broker.userFor(id)).at(-1)!);
  broker.account(teamUser, "gmail", "team@acme.test");
  broker.account(teamUser, "slack", "team@acme.test");
  bot = (await team.as(owner, "POST", "/api/bots", { name: "Scout", visibility: "everyone" })).body.bot;
}, hostTimeout(120_000));

afterAll(async () => {
  await fx?.close();
  await broker?.close();
  await new Promise((resolve) => adminServer?.close(resolve));
});

it("tells the portal it reads tiers", async () => {
  await rules(null);
  expect(portal.supports).toEqual([...TEAM_POLICY_SUPPORTS]);
  expect(portal.supports).toContain("tiers");
}, hostTimeout(30_000));

it("holds a member in a tier to its apps on the team's connections, never an owner or a member it doesn't name", async () => {
  await rules({ tiers: TIERS });
  const before = callsBy(teamUser);
  const refused = await turn(ada, [call("GMAIL_FETCH_EMAILS")]);
  expect(refused).toContain("Gmail isn't available to your role at Acme. Ask an admin if you need it. Nothing was run.");
  expect(callsBy(teamUser), "her Gmail call never reached the team's Gmail").toBe(before);

  expect(await turn(ada, [call("SLACK_LIST_CHANNELS")])).not.toContain("isn't available to your role");
  expect(callsBy(teamUser), "Slack is in her tier").toBe(before + 1);

  const code = await turn(ada, [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", server: "composio", input: { tools: [{ tool_slug: "COMPOSIO_PROXY_EXECUTE", arguments: {} }] } }]);
  expect(code).toContain("bots can't run code against them");

  expect(await turn(owner, [call("GMAIL_FETCH_EMAILS")])).not.toContain("isn't available to your role");
  expect(await turn(cleo, [call("GMAIL_FETCH_EMAILS")])).not.toContain("isn't available to your role");
  expect(callsBy(teamUser), "the owner and Cleo, whom no tier names, both ran").toBe(before + 3);
}, hostTimeout(240_000));

it("keeps her own connections to her tier too, and lists only what it allows", async () => {
  expect((await team.as(owner, "PUT", "/api/team/connection-scopes", { kind: "app", id: "gmail", scope: "person" })).status).toBe(200);
  expect((await team.as(owner, "PUT", "/api/team/connection-scopes", { kind: "app", id: "slack", scope: "person" })).status).toBe(200);
  try {
    const refused = await team.as(ada, "POST", "/api/team/my-connections/apps/gmail/connect", {});
    expect(refused.status).toBe(403);
    expect(refused.body.error).toContain("Gmail isn't available to your role at Acme");
    expect(((await team.as(ada, "GET", "/api/team/my-connections")).body.apps as Array<{ slug: string }>).map((app) => app.slug)).toEqual(["slack"]);
    expect(((await team.as(cleo, "GET", "/api/team/my-connections")).body.apps as Array<{ slug: string }>).map((app) => app.slug)).toEqual(["gmail", "slack"]);
  } finally {
    await team.as(owner, "PUT", "/api/team/connection-scopes", { kind: "app", id: "gmail", scope: "team" });
    await team.as(owner, "PUT", "/api/team/connection-scopes", { kind: "app", id: "slack", scope: "team" });
  }
}, hostTimeout(60_000));

it("gives a member the rules don't name the default tier, a tier they don't define nothing, and lifts with the rules", async () => {
  await rules({ tiers: { ...TIERS, default: "junior" } });
  expect(await turn(cleo, [call("GMAIL_FETCH_EMAILS")])).toContain("Gmail isn't available to your role at Acme");

  // A tier the rules don't define allows nothing: not an app, not a model, so her turn doesn't start.
  await rules({ tiers: { list: [], people: { [ADA.email]: "gone" } } });
  const thread = await team.as(ada, "POST", `/api/bots/${bot.id}/tasks`, { title: "Gone" });
  const none = await team.as(ada, "POST", `/api/bots/${bot.id}/messages`, { text: "Go.", threadId: thread.body.task.threadId });
  expect([none.status, none.body.error]).toEqual([409, expect.stringContaining("isn't available to your role at Acme")]);

  await rules(null);
  const before = callsBy(teamUser);
  expect(await turn(ada, [call("GMAIL_FETCH_EMAILS")])).not.toContain("isn't available to your role");
  expect(callsBy(teamUser)).toBe(before + 1);
}, hostTimeout(240_000));

it("refuses rules whose tiers it can't read, and keeps the last good ones", async () => {
  await rules({ tiers: TIERS });
  const document = { schema: 1, limits: { tiers: { list: [{ id: "Junior!", name: "x", apps: "all" }], people: {} } } };
  portal.answer = { policy: { version: ++portal.version, fingerprint: teamPolicyFingerprint(document), document } };
  expect((await team.signed("POST", "/api/cloud/team/policy-changed", {})).status).toBe(200);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(portal.loaded, "the last good rules stay in force").toBe(teamPolicyFingerprint({ schema: 1, limits: { tiers: TIERS } }));
  expect(await turn(ada, [call("GMAIL_FETCH_EMAILS")])).toContain("Gmail isn't available to your role at Acme");
  expect(JSON.parse(readFileSync(join(team.home, ".openmausbot", "team-policy.json"), "utf8")).document.limits.tiers.people).toEqual(TIERS.people);
}, hostTimeout(120_000));

it("holds a member's turns to their tier's engines and models, never an owner's or another member's", async () => {
  const send = async (token: string) => {
    rmSync(join(team.home, "dump.json"), { force: true });
    const thread = await team.as(token, "POST", `/api/bots/${bot.id}/tasks`, { title: "Models" });
    return team.as(token, "POST", `/api/bots/${bot.id}/messages`, { text: "Hello.", threadId: thread.body.task.threadId });
  };
  const model = ((await team.as(owner, "GET", "/api/bots")).body.bots as Array<{ id: string; modelSelection: { model: string } }>).find((one) => one.id === bot.id)!.modelSelection.model;
  writeFileSync(join(team.home, "tool-calls.json"), "[]");

  await rules({ tiers: { list: [{ id: "junior", name: "Junior", apps: "all", engines: ["codex"] }], people: { [ADA.email]: "junior" } } });
  const refused = await send(ada);
  expect([refused.status, refused.body.error], JSON.stringify(refused.body)).toEqual([409, expect.stringContaining("isn't available to your role at Acme. Ask an admin, or choose another model for this bot.")]);
  expect(existsSync(join(team.home, "dump.json")), "her turn never reached the engine").toBe(false);
  for (const token of [owner, cleo]) expect((await send(token)).status).toBe(202);

  // A model list: her bot's model and its versions pass, anything else is refused.
  await rules({ tiers: { list: [{ id: "junior", name: "Junior", apps: "all", models: [model] }], people: { [ADA.email]: "junior" } } });
  expect((await send(ada)).status).toBe(202);
  await rules({ tiers: { list: [{ id: "junior", name: "Junior", apps: "all", models: ["some-cheaper-model"] }], people: { [ADA.email]: "junior" } } });
  const cheaper = await send(ada);
  expect([cheaper.status, cheaper.body.error]).toEqual([409, expect.stringContaining(`(${model}) isn't available to your role at Acme`)]);
  await rules(null);
  expect((await send(ada)).status).toBe(202);
}, hostTimeout(180_000));

it("holds a routine a member wrote to their tier, as their own turn would be", async () => {
  await rules({ tiers: TIERS });
  writeFileSync(join(team.home, "tool-calls.json"), JSON.stringify([call("GMAIL_FETCH_EMAILS")]));
  const created = await team.as(ada, "POST", "/api/routines", { name: "Inbox", prompt: "Check the inbox.", botId: bot.id, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const before = callsBy(teamUser);
  const started = await team.as(ada, "POST", `/api/routines/${created.body.routine.id}/run`);
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const runId = started.body.run.id as string;
  let words = "";
  await expect.poll(async () => {
    const run = ((await team.as(ada, "GET", "/api/routines")).body.runs as Array<{ id: string; status: string; threadId: string }>).find((one) => one.id === runId)!;
    if (["queued", "running", "starting", "waiting", "pending"].includes(run.status)) return false;
    words = JSON.stringify((await team.as(ada, "GET", `/api/threads/${run.threadId}/messages?limit=200`)).body);
    return true;
  }, { timeout: 60_000, interval: 200 }).toBe(true);
  expect(words).toContain("Gmail isn't available to your role at Acme");
  expect(callsBy(teamUser), "her routine never reached the team's Gmail").toBe(before);
  await rules(null);
}, hostTimeout(120_000));
