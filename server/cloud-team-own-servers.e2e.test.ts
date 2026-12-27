// A real Team Cloud with a fake MCP server that asks each person to sign in. What the Apps page does: an admin adds it for
// each person, everyone signs in for themselves, and a conversation calls it only as the person it belongs to.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { CLOUD_HOST, launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { startBrokerFake, type BrokerFake } from "./testing/broker-fake.ts";
import { startFakeHttpMcp, type FakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { startFakeOAuth, type FakeOAuth } from "./testing/fake-oauth-server.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ENGINE = `process.env.FAKE_CLAUDE_DUMP = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/dump.json";
process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/tool-calls.json";`;
const PEOPLE = { olive: "owner", ada: "admin", bob: "member", eve: "member" } as const;
type Who = keyof typeof PEOPLE;

let fx: CloudSendFixture, team: CloudTeamFixture, broker: BrokerFake, notes: FakeHttpMcp, oauth: FakeOAuth;
const token = {} as Record<Who, string>, thread = {} as Record<Who, string>;
let botId = "";
const as = (who: Who, method: string, path: string, body?: unknown) => team.as(token[who], method, path, body);

beforeAll(async () => {
  broker = await startBrokerFake();
  oauth = await startFakeOAuth();
  notes = await startFakeHttpMcp({ tools: [{ name: "read_notes" }], acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
  fx = await launchCloudSendFixture({ onePasswordToken: "ops_fake-team-own-servers", broker, team: { id: "team-acme-1", name: "Acme", engine: ENGINE, env: { OMB_BOT_BOX: "0" } } });
  team = fx.team!;
  const teamUser = broker.userFor(broker.installationIds().filter((id) => id !== fx.desktopInstallation?.id && broker.actingUser(id) === broker.userFor(id)).at(-1)!);
  broker.account(teamUser, "slack", "acme@acme.test");
  for (const who of Object.keys(PEOPLE) as Who[]) token[who] = (await team.pair({ email: `${who}@acme.test`, role: PEOPLE[who] })).token!;
  botId = (await as("olive", "POST", "/api/bots", { name: "Scout", visibility: "everyone" })).body.bot.id;
  for (const who of ["ada", "bob"] as const) thread[who] = (await as(who, "POST", `/api/bots/${botId}/tasks`, { title: who })).body.task.threadId;
}, hostTimeout(120_000));

afterAll(async () => {
  await fx?.close();
  await Promise.all([broker?.close(), notes?.close(), oauth?.close()]);
});

/** Goes through the provider's page and back to the Team Cloud's own address, as the person's browser does. */
async function finishSignIn(authorizationUrl: string): Promise<string> {
  const back = new URL((await fetch(authorizationUrl, { redirect: "manual" })).headers.get("location")!), base = new URL(team.base);
  return new Promise((resolve, reject) => {
    get({ hostname: base.hostname, port: base.port, path: `/mcp-oauth/callback${back.search}`, headers: { host: CLOUD_HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; }).on("end", () => resolve(text));
    }).on("error", reject);
  });
}

/** One turn in which the bot calls the notes server: the sign-in that reached it, if any, and how the step went. */
async function readNotes(who: "ada" | "bob") {
  const dump = join(team.home, "dump.json"), path = `/api/threads/${thread[who]}/messages?limit=200`;
  type Row = { kind: string; tool?: { name?: string; ok?: boolean; output?: string } };
  const steps = async () => ((await as(who, "GET", path)).body.messages as Row[]).filter((row) => row.tool?.name?.includes("read_notes") && row.tool.ok !== undefined);
  writeFileSync(join(team.home, "tool-calls.json"), JSON.stringify([{ name: "read_notes", server: "notes", input: {} }]));
  rmSync(dump, { force: true });
  const before = (await steps()).length, seen = notes.seenHeaders.length;
  const sent = await as(who, "POST", `/api/bots/${botId}/messages`, { text: "Read my notes.", threadId: thread[who] });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await expect.poll(async () => existsSync(dump) && (await steps()).length > before, { timeout: 60_000, interval: 100 }).toBe(true);
  const signIn = notes.seenHeaders.slice(seen).at(-1)?.authorization;
  if (signIn) expect(readFileSync(dump, "utf8"), "the engine never holds it").not.toContain(signIn.slice("Bearer ".length));
  return { signIn, step: (await steps()).at(-1)!.tool! };
}
const mineOf = async (who: Who) => ((await as(who, "GET", "/api/team/my-connections")).body.mcp as Array<{ name: string; connected: boolean }>).find((server) => server.name === "notes");
let bobs = "";

it("an admin adds a server for each person, and a member's own sign-in reaches only that member's conversation", async () => {
  expect((await as("bob", "POST", "/api/mcp/servers", { name: "notes", type: "http", url: notes.url, headers: {} })).status, "a member adds none").toBe(403);
  expect((await as("ada", "POST", "/api/mcp/servers", { name: "notes", type: "http", url: notes.url, headers: {} })).status).toBeLessThan(300);
  expect((await as("ada", "PUT", "/api/team/connection-scopes", { kind: "mcp", id: "notes", scope: "person" })).status).toBe(200);
  expect((await as("ada", "POST", "/api/mcp/servers/notes/test")).body).toMatchObject({ ok: false, auth: "required" });
  expect((await as("ada", "PATCH", "/api/mcp/servers/notes", { enabled: true })).status).toBe(200);

  expect(await mineOf("bob")).toMatchObject({ connected: false, offers: "sign-in" });
  const started = await as("bob", "POST", "/api/team/my-connections/mcp/notes/sign-in");
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  expect(await mineOf("bob"), "the page keeps waiting").toMatchObject({ connected: false, signingIn: true });
  expect(await finishSignIn(started.body.auth.authorizationUrl)).toContain("Signed in.");
  expect(await mineOf("bob")).toMatchObject({ connected: true, how: "sign-in" });
  expect(await mineOf("ada"), "bob's sign-in is his alone").toMatchObject({ connected: false });
  expect(await mineOf("ada"), "nor did hers ever stop: she has made none").not.toHaveProperty("reconnect");

  const bob = await readNotes("bob");
  expect(bob.step, "his conversation calls it").toMatchObject({ ok: true });
  bobs = bob.signIn!;
  expect(oauth.isValid(bobs)).toBe(true);
  const ada = await readNotes("ada");
  expect(ada.step.ok, "hers has no account to call it with").toBe(false);
  expect(ada.signIn).toBeUndefined();
}, hostTimeout(180_000));

it("an admin who signs in where the team's servers are listed gets her own account, in her own conversation", async () => {
  const started = await as("ada", "POST", "/api/mcp/servers/notes/sign-in");
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  await finishSignIn(started.body.auth.authorizationUrl);
  expect((await as("ada", "GET", `/api/mcp/servers/notes/sign-in/${started.body.auth.flowId}`)).body.auth.phase).toBe("succeeded");
  expect(await mineOf("ada")).toMatchObject({ connected: true });
  const listed = async (who: Who) => ((await as(who, "GET", "/api/mcp/servers")).body.servers as Array<{ name: string; auth?: string }>).find((server) => server.name === "notes")!.auth;
  expect(await listed("ada")).toBe("signed-in");
  expect(await listed("olive"), "the owner's own is still to be made").not.toBe("signed-in");
  expect(await mineOf("eve")).toMatchObject({ connected: false });

  expect((await as("ada", "POST", "/api/mcp/servers/notes/test")).body, "Test asks as her").toMatchObject({ ok: true });
  const ada = await readNotes("ada");
  expect(ada.step).toMatchObject({ ok: true });
  expect(oauth.isValid(ada.signIn)).toBe(true);
  expect(ada.signIn).not.toBe(bobs);
  expect((await readNotes("bob")).signIn, "bob's conversation keeps his").toBe(bobs);

  expect((await as("ada", "POST", "/api/mcp/servers/notes/sign-out")).status).toBe(200);
  expect(await mineOf("ada")).toMatchObject({ connected: false });
  expect(await mineOf("bob"), "she signed out of hers alone").toMatchObject({ connected: true });
}, hostTimeout(180_000));

it("a member adds an app nobody connected here as their own, and never one the team holds", async () => {
  expect((await as("eve", "POST", "/api/team/my-connections/apps/linear/connect", {})).status, "connecting alone adds nothing").toBe(409);
  const added = await as("eve", "POST", "/api/team/my-connections/apps/linear/connect", { add: true });
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  expect(added.body.url).toMatch(/^https:\/\//);
  expect((await as("eve", "POST", "/api/team/my-connections/apps/slack/connect", { add: true })).status).toBe(409);
  const bob = (await as("bob", "GET", "/api/team/my-connections?shared=1")).body as { apps: Array<{ slug: string; connected: boolean }>; canAddApps: boolean; shared: { apps: Array<{ slug: string }> } };
  expect(bob).toMatchObject({ canAddApps: true });
  expect(bob.shared.apps, "names alone").toEqual([{ slug: "slack", name: "Slack" }]);
  expect(bob.apps).toEqual([expect.objectContaining({ slug: "linear", connected: false })]);
  const cards = (await as("bob", "GET", "/api/team/my-connections?catalog=1")).body.cards as Array<{ slug: string }>;
  expect(cards.length).toBeGreaterThan(5);
}, hostTimeout(60_000));
