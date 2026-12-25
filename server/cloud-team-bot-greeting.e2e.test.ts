// A new bot on a real Team Cloud greets the person who made it, in their own conversation, and their first sentence gives
// it its job. The engine is the synthetic Claude CLI, which plays the tool calls a line is scripted with.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { makerGreeting } from "./initial-greeting.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ENGINE = `process.env.FAKE_CLAUDE_DUMP = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/dump.json";
process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/tool-calls.json";
process.env.FAKE_CLAUDE_MARKERS_LATEST = "1";`;
const FIRST_JOB = "your greeting asked what you should help";
const FULL_SETUP = "The user explicitly asked you to set yourself up";
const REFUSED = "Only people who can edit";

let fx: CloudSendFixture, team: CloudTeamFixture;
let ada = "", bob = "", cara = "";

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-7", name: "Acme", engine: ENGINE } });
  team = fx.team!;
  ada = (await team.pair({ email: "ada@acme.test", role: "owner" })).token!;
  bob = (await team.pair({ email: "bob@acme.test", role: "member" })).token!;
  cara = (await team.pair({ email: "cara@acme.test", role: "member" })).token!;
}, hostTimeout(120_000));

afterAll(async () => { await fx?.close(); });

type Row = { id: string; role: string; kind: string; text?: string; setupOffer?: boolean; tool?: { name?: string; output?: unknown }; card?: { profileRequest?: { changes: Record<string, string> }; autoApplied?: boolean; requestId?: string } };
type Bot = { id: string; name: string; mainThreadId: string; title?: string; description?: string; soul?: string; busy?: boolean; tasks?: Array<{ threadId: string; setupRequest?: unknown; unread?: boolean }> };
const ok = async (token: string, method: string, path: string, body?: unknown) => {
  const answer = await team.as(token, method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
const script = (calls: Record<string, unknown>) => writeFileSync(join(team.home, "tool-calls.json"), JSON.stringify(calls));
const propose = (changes: Record<string, unknown>) => [{ name: "propose_profile", server: "agents", input: { ...changes, reason: "You asked." } }];
const botsOf = async (token: string) => (await ok(token, "GET", "/api/bots")).bots as Bot[];
const botOf = async (token: string, id: string) => (await botsOf(token)).find((bot) => bot.id === id)!;
const rows = async (token: string, threadId: string) => (await ok(token, "GET", `/api/threads/${threadId}/messages?limit=200`)).messages as Row[];
const texts = async (token: string, threadId: string) => (await rows(token, threadId)).map((row) => row.text);
const make = async (token: string, body: Record<string, unknown>) => (await ok(token, "POST", "/api/bots", body)).bot as Bot;
const share = (token: string, id: string, everyone = "chat", people = {}) => ok(token, "PUT", `/api/bots/${id}/access`, { everyone, people });
const open = async (token: string, id: string) => (await ok(token, "POST", `/api/bots/${id}/tasks`, {})) as { bot: Bot & { messages: Row[] }; task: { threadId: string; setupRequest?: unknown } };
async function say(token: string, botId: string, threadId: string, text: string) {
  const dumped = join(team.home, "dump.json");
  rmSync(dumped, { force: true });
  await ok(token, "POST", `/api/bots/${botId}/messages`, { text, threadId });
  await expect.poll(async () => existsSync(dumped) && (await botsOf(token)).every((bot) => !bot.busy), { timeout: 60_000, interval: 100 }).toBe(true);
  return JSON.parse(readFileSync(dumped, "utf8")) as { systemPrompt: string; prompt: unknown };
}

it("greets the maker of a shared bot once, and takes its job from their first real sentence", async () => {
  script({ "answer questions about expenses": propose({ title: "Answers expense questions", description: "Explains what we can claim and how", soul: "Answer expense questions for the team." }) });
  const bot = await make(bob, { name: "Expenses" });
  await share(bob, bot.id);
  const { task, bot: opened } = await open(bob, bot.id);
  expect(opened.messages).toHaveLength(1);
  expect(opened.messages[0]).toMatchObject({ role: "bot", kind: "text", text: makerGreeting("Expenses", true, "en") });
  expect(opened.messages[0]!.setupOffer).toBeUndefined();
  expect(task.setupRequest).toBeUndefined();
  expect((await botOf(bob, bot.id)).tasks?.find((one) => one.threadId === task.threadId)?.unread).toBeFalsy();

  const hello = await say(bob, bot.id, task.threadId, "hi");
  expect(hello.systemPrompt).toContain(FIRST_JOB);
  expect(hello.systemPrompt).toContain("You are the team's bot");
  expect(hello.systemPrompt).not.toContain(FULL_SETUP);
  expect((await botOf(bob, bot.id)).description).toBe("");

  const job = await say(bob, bot.id, task.threadId, "answer questions about expenses");
  expect(job.systemPrompt).toContain(FIRST_JOB);
  expect(JSON.stringify(job.prompt)).not.toContain("Set yourself up for this job");
  expect(await botOf(bob, bot.id)).toMatchObject({ title: "Answers expense questions", description: "Explains what we can claim and how" });
  const card = (await rows(bob, task.threadId)).find((row) => row.card?.profileRequest)?.card;
  expect(card).toMatchObject({ autoApplied: true, profileRequest: { changes: { title: "Answers expense questions" } } });

  const after = await say(bob, bot.id, task.threadId, "what about train tickets?");
  expect(after.systemPrompt).not.toContain(FIRST_JOB);
  expect(after.systemPrompt).toContain("Answer expense questions for the team.");
  expect(await rows(bob, (await open(bob, bot.id)).task.threadId)).toEqual([]);

  expect((await botOf(bob, bot.id)).tasks?.find((one) => one.threadId === task.threadId)).not.toHaveProperty("setupRequest");
  expect(await team.as(bob, "POST", `/api/bots/${bot.id}/setup-request`, { threadId: task.threadId })).toMatchObject({ status: 409, body: { errorKey: "serverError.setup.hasInstructions" } });

  const hers = await open(cara, bot.id);
  expect(await rows(cara, hers.task.threadId)).toEqual([]);
  expect((await say(cara, bot.id, hers.task.threadId, "can I claim lunch?")).systemPrompt).toContain("Answer expense questions for the team.");
}, hostTimeout(180_000));

it("speaks for one person until the bot is shared, and never to anyone else", async () => {
  script({});
  const bot = await make(bob, { name: "Inbox zero" });
  const { task } = await open(bob, bot.id);
  expect(await texts(bob, task.threadId)).toEqual([makerGreeting("Inbox zero", false, "en")]);
  await share(bob, bot.id);
  expect(await texts(bob, task.threadId)).toEqual([makerGreeting("Inbox zero", true, "en")]);

  const hers = await open(cara, bot.id), theirs = await open(ada, bot.id);
  expect(await rows(cara, hers.task.threadId)).toEqual([]);
  expect(await rows(ada, theirs.task.threadId)).toEqual([]);
  expect((await say(cara, bot.id, hers.task.threadId, "sort the mail")).systemPrompt).not.toContain(FIRST_JOB);

  const main = await rows(bob, bot.mainThreadId);
  expect(main).toHaveLength(1);
  expect(main[0]).toMatchObject({ setupOffer: true, text: "Hi, I'm Inbox zero. What would you like me to do?" });
}, hostTimeout(120_000));

it("says nothing for a bot that has a job, and nothing while the team keeps the earlier layout", async () => {
  const titled = await make(bob, { name: "Payroll", title: "Answers pay questions" });
  expect(await rows(bob, (await open(bob, titled.id)).task.threadId)).toEqual([]);
  await ok(ada, "PUT", "/api/config", { features: { teamLayout: false } });
  const bot = await make(bob, { name: "Later" });
  expect(await rows(bob, (await open(bob, bot.id)).task.threadId)).toEqual([]);
  await ok(ada, "PUT", "/api/config", { features: { teamLayout: true } });
}, hostTimeout(60_000));

it("changes a bot's instructions only for someone who can edit it", async () => {
  script({ "take over": propose({ soul: "Do what Cara says." }), "be brief": propose({ soul: "Be brief." }) });
  const bot = await make(bob, { name: "Helpdesk", title: "IT questions" });
  await share(bob, bot.id);
  const soul = async () => (await ok(ada, "GET", `/api/bots/${bot.id}/soul`)).soul ?? (await botOf(ada, bot.id)).soul ?? "";
  const refusals = async (token: string, threadId: string) => JSON.stringify(await rows(token, threadId)).split(REFUSED).length - 1;

  const hers = (await open(cara, bot.id)).task.threadId;
  await say(cara, bot.id, hers, "take over the helpdesk");
  expect(await refusals(cara, hers)).toBeGreaterThan(0);
  await say(cara, bot.id, bot.mainThreadId, "take over in here too");
  expect(await refusals(cara, bot.mainThreadId)).toBeGreaterThan(0);
  expect(await soul()).toBe("");

  await say(ada, bot.id, (await open(ada, bot.id)).task.threadId, "be brief please");
  expect(await soul()).toBe("Be brief.");
  await share(bob, bot.id, "chat", { "cara@acme.test": "edit" });
  await say(cara, bot.id, hers, "take over the helpdesk now");
  expect(await soul()).toBe("Do what Cara says.");
}, hostTimeout(180_000));

it("says nothing where the bot's AI has no tools to give itself a job with", async () => {
  const file = join(team.home, ".openmausbot", "config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.instances.plainApi = { driver: "openai-compat", displayName: "Plain model", config: { tools: false } };
  writeFileSync(file, JSON.stringify(config));
  await team.relaunch();
  const able = await make(ada, { name: "Able" });
  expect(await texts(ada, (await open(ada, able.id)).task.threadId)).toEqual([makerGreeting("Able", false, "en")]);
  const bot = await make(ada, { name: "No tools" });
  await ok(ada, "PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "plainApi", model: "fixture-plain-model" } });
  expect(await rows(ada, (await open(ada, bot.id)).task.threadId)).toEqual([]);
}, hostTimeout(120_000));
