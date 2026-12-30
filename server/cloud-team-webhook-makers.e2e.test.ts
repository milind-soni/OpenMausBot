// A webhook on a real Team Cloud is the work of whoever made it, as a schedule is of whoever wrote it: once they may no
// longer use a bot it reaches, or leave the team, it is off, its calls are answered as a paused webhook's are, and it
// stays off until someone turns it on. Ada is an Admin throughout, Cole and Hal until they are members; Eve, Dan, Fay and
// Gil may edit the bots they have make one. The engine is the synthetic Claude CLI.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { personKey } from "./person-key.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ENGINE = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/calls.json";
process.env.FAKE_CLAUDE_RELEASE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/release";`;
const PEOPLE = { ada: "admin", cole: "admin", hal: "admin", eve: "member", dan: "member", fay: "member", gil: "member" } as const;
type Who = keyof typeof PEOPLE;
type Bot = { id: string; name: string; busy?: boolean; activity?: string };
type Hook = { id: string; endpointId: string; name: string; enabled: boolean };
type Run = { id: string; status: string; webhookId?: string };
type Attempt = { webhookId: string; outcome: string; statusCode: number; reason?: string };
type Call = { name: string; server?: "agents"; input: Record<string, unknown>; hold?: true };
const email = (who: Who) => `${who}@acme.test`;
const PAUSED = { status: 409, body: { error: "This webhook is paused" } };

let fx: CloudSendFixture, team: CloudTeamFixture;
const token = {} as Record<Who, string>;
let helpdesk: Bot, desk: Bot, ledger: Bot;

const as = (who: Who, method: string, path: string, body?: unknown) => team.as(token[who], method, path, body);
const ok = async (who: Who, method: string, path: string, body?: unknown) => {
  const answer = await as(who, method, path, body);
  expect(answer.status, `${who} ${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
const script = (calls: Call[]) => writeFileSync(join(team.home, "calls.json"), JSON.stringify(calls));
const release = (open: boolean) => (open ? writeFileSync(join(team.home, "release"), "") : rmSync(join(team.home, "release"), { force: true }));
const poll = (check: () => Promise<boolean>) => expect.poll(check, { timeout: hostTimeout(60_000), interval: 150 }).toBe(true);
const quiet = async () => ((await ok("ada", "GET", "/api/bots?messages=0")).bots as Bot[]).every((bot) => bot.activity !== "working" && !bot.busy);
/** One turn that makes this call for the person, as asking the bot for it does. */
async function ask(who: Who, bot: Bot, input: Record<string, unknown>): Promise<string> {
  const threadId = (await ok(who, "POST", `/api/bots/${bot.id}/tasks`, { title: `${who}'s` })).task.threadId as string;
  script([{ name: "trigger", server: "agents", input }]);
  await ok(who, "POST", `/api/bots/${bot.id}/messages`, { text: "Please do it", threadId });
  const lines = async () => (await ok(who, "GET", `/api/threads/${threadId}/messages?limit=200`)).messages as Array<{ role: string }>;
  await poll(async () => (await lines()).some((line) => line.role === "bot") && await quiet());
  script([]);
  return JSON.stringify(await lines());
}
const made = async (name: string) => (await ok("ada", "POST", "/api/bots", { name })).bot as Bot;
const share = (bot: Bot, change: unknown) => ok("ada", "PATCH", `/api/bots/${bot.id}/access`, change);
const listed = async () => (await ok("ada", "GET", "/api/webhooks")) as { webhooks: Hook[]; attempts: Attempt[] };
const hookNamed = async (name: string) => (await listed()).webhooks.find((hook) => hook.name === name)!;
const isOn = async (name: string) => (await hookNamed(name)).enabled;
/** A webhook the person had the bot make. */
async function makes(who: Who, bot: Bot, name: string): Promise<Hook> {
  const said = await ask(who, bot, { action: "create", when: "webhook", name, instructions: `Look at the ${name}` });
  const hook = await hookNamed(name);
  expect(hook, said).toBeDefined();
  return hook;
}
/** What another app gets back for a call to the webhook's address. */
async function calls(hook: Hook, payload: unknown = { text: "A new order" }): Promise<{ status: number; body: Record<string, unknown> }> {
  const { credential } = await ok("ada", "GET", `/api/webhooks/${hook.id}/address`);
  const receiver = team.base.replace(/:(\d+)$/, (_: string, port: string) => `:${Number(port) + 1}`);
  const answer = await fetch(`${receiver}/hooks/${hook.endpointId}/${encodeURIComponent(credential.secret)}`, { method: "POST",
    headers: { "content-type": "application/json", "x-github-event": "pull_request" }, body: JSON.stringify(payload) });
  return { status: answer.status, body: await answer.json() as Record<string, unknown> };
}
const runsOf = async (hook: Hook) => ((await ok("ada", "GET", "/api/routines")).runs as Run[]).filter((run) => run.webhookId === hook.id);
const statusesOf = async (hook: Hook) => (await runsOf(hook)).map((run) => run.status);
const completes = (hook: Hook, count: number) => poll(async () => (await statusesOf(hook)).filter((status) => status === "completed").length === count && await quiet());

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-makers-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-makers", name: "Acme", engine: ENGINE } });
  team = fx.team!;
  script([]);
  for (const who of Object.keys(PEOPLE) as Who[]) token[who] = (await team.pair({ email: email(who), role: PEOPLE[who] })).token!;
  [helpdesk, desk, ledger] = [await made("Helpdesk"), await made("Front desk"), await made("Ledger")];
  await share(helpdesk, { people: { [email("eve")]: "edit", [email("fay")]: "edit" } });
  await share(desk, { everyone: "edit" });
  await ok("ada", "POST", "/api/sidebar-sections", { name: "Finance", botIds: [ledger.id], people: [{ name: "Gil", email: email("gil"), lead: true }] });
}, hostTimeout(240_000));

/** A test that stopped while the engine was held leaves nothing going on for the next one. */
afterEach(async () => {
  release(true);
  script([]);
  await poll(quiet);
}, hostTimeout(90_000));

afterAll(async () => { await fx?.close(); }, hostTimeout(60_000));

it("starts nothing once its maker lost the bot, is answered as a paused one, and stays off when they have the bot again", async () => {
  const orders = await makes("eve", helpdesk, "orders");
  expect((await calls(orders)).status).toBe(202);
  await completes(orders, 1);
  const { webhook: byHand } = await ok("ada", "POST", "/api/webhooks", { name: "By hand", prompt: "Look", botId: helpdesk.id });
  await ok("ada", "PATCH", `/api/webhooks/${byHand.id}`, { enabled: false });
  expect(await calls(byHand)).toEqual(PAUSED);

  release(false);
  script([{ name: "Bash", input: { command: "gh run watch 42" }, hold: true }]);
  expect((await calls(orders)).status).toBe(202);
  await poll(async () => (await statusesOf(orders)).includes("running"));
  expect((await calls(orders)).status, "and one that waits its turn").toBe(202);
  await share(helpdesk, { people: { [email("eve")]: null } });
  expect(await isOn("orders")).toBe(false);
  await poll(async () => (await statusesOf(orders)).every((status) => status === "completed" || status === "cancelled"));
  expect((await statusesOf(orders)).sort(), "the one going on ends too").toEqual(["cancelled", "cancelled", "completed"]);
  release(true);
  script([]);

  expect(await calls(orders)).toEqual(PAUSED);
  expect(await runsOf(orders)).toHaveLength(3);
  const { webhooks, attempts } = await listed();
  const last = (hook: Hook) => { const { outcome, statusCode, reason } = attempts.findLast((one) => one.webhookId === hook.id)!; return { outcome, statusCode, reason }; };
  expect(last(orders)).toEqual(last(byHand));
  const eves = new RegExp(`${email("eve")}|${personKey({ id: "", email: email("eve") })}`);
  expect(JSON.stringify({ webhooks, attempts }), "no list says whose it is").not.toMatch(eves);

  await share(helpdesk, { people: { [email("eve")]: "edit" } });
  expect(await isOn("orders"), "hers again, and still off").toBe(false);
  expect(await calls(orders)).toEqual(PAUSED);
  await ask("eve", helpdesk, { action: "resume", trigger_id: orders.id });
  expect((await calls(orders)).status).toBe(202);
  await completes(orders, 2);
  await share(helpdesk, { people: { [email("eve")]: "view" } });
  expect(await calls(orders), "still hers, so it stops again").toEqual(PAUSED);
}, hostTimeout(240_000));

it("stops when the bot is no longer everyone's, whichever way it was made", async () => {
  const issues = await makes("dan", desk, "issues");
  const { trigger: reviews } = await ok("hal", "POST", "/api/trigger-recipes", { recipeId: "github-pr-opened", botId: desk.id, target: "acme/app" });
  const opened = { action: "opened", repository: { full_name: "acme/app" } };
  expect((await calls(reviews, opened)).status, "its first call is only a sample").toBe(202);
  await ok("ada", "PATCH", `/api/webhooks/${reviews.id}`, { enabled: true });
  token.hal = (await team.pair({ email: email("hal"), role: "member" })).token!;
  const { webhook: adas } = await ok("ada", "POST", "/api/webhooks", { name: "Ada's", prompt: "Look", botId: desk.id });
  for (const hook of [issues, reviews, adas] as Hook[]) expect((await calls(hook, opened)).status).toBe(202);
  await share(desk, { everyone: "view" });
  expect([await isOn("issues"), await isOn(reviews.name), await isOn("Ada's")]).toEqual([false, false, true]);
  for (const hook of [issues, reviews] as Hook[]) expect(await calls(hook, opened)).toEqual(PAUSED);
  expect((await calls(adas)).status, "an Admin uses every bot").toBe(202);

  // Whoever turns on what Dan made without writing it themselves makes it nobody's, as with his schedules.
  await ok("ada", "PATCH", `/api/webhooks/${issues.id}`, { enabled: true });
  expect((await calls(issues)).status).toBe(202);
  await share(desk, { everyone: "edit" });
  await share(desk, { everyone: "none" });
  expect(await isOn("issues")).toBe(true);
  await share(desk, { everyone: "edit" });
  await poll(quiet);
}, hostTimeout(240_000));

it("stops when its maker leaves the team, and the Admins read that it did", async () => {
  const [open, named] = [await makes("fay", desk, "open"), await makes("fay", helpdesk, "named")];
  expect((await team.signed("POST", "/api/cloud/team/member-left", { email: email("fay") })).status).toBe(200);
  for (const hook of [open, named]) {
    expect(await isOn(hook.name)).toBe(false);
    expect(await calls(hook)).toEqual(PAUSED);
  }
  type Entry = { action: string; target?: { name?: string }; after?: Record<string, unknown> };
  let rows: Entry[] = [];
  await poll(async () => {
    rows = ((await ok("ada", "GET", "/api/admin-activity?what=all")).entries as Entry[]).filter((row) => row.action === "webhook.update" && [open.name, named.name].includes(row.target?.name ?? ""));
    return rows.length === 2;
  });
  expect(rows.map((row) => row.after)).toEqual([{ enabled: false }, { enabled: false }]);
  await ok("ada", "PATCH", `/api/webhooks/${open.id}`, { enabled: true });
  expect((await calls(open)).status).toBe(202);
  await completes(open, 1);
  expect(readFileSync(join(team.home, ".openmausbot", "webhooks.json"), "utf8"), "nothing names who left").not.toContain(personKey({ id: "", email: email("fay") }));
}, hostTimeout(240_000));

it("posts into no group chat its maker may no longer write in", async () => {
  const [newsroom, events] = [await made("Newsroom"), await made("Events")];
  await share(newsroom, { everyone: "view", people: { [email("cole")]: "chat" } });
  await share(events, { everyone: "view" });
  const { group } = await ok("cole", "POST", "/api/groups", { name: "Launch", memberIds: [newsroom.id, events.id] });
  const { webhook: news } = await ok("cole", "POST", "/api/webhooks", { name: "news", prompt: "", botId: newsroom.id, delivery: "post", groupId: group.id });
  const posted = async () => ((await ok("ada", "GET", `/api/threads/${group.threadId}/messages?limit=200`)).messages as Array<{ text?: string }>).map((line) => line.text);
  expect((await calls(news, { text: "It is out" })).status).toBe(202);
  expect(await posted()).toContain("It is out");
  // No longer an Admin, he may use the bot that posts, and only see the other one in the group chat.
  token.cole = (await team.pair({ email: email("cole"), role: "member" })).token!;
  expect(await calls(news, { text: "One more thing" })).toEqual(PAUSED);
  expect(await isOn("news")).toBe(false);
  expect(await posted()).not.toContain("One more thing");
}, hostTimeout(120_000));

it("stops when the bot leaves the department its maker has it through, and when its maker comes off that department", async () => {
  const stock = await made("Stock");
  await ok("ada", "PATCH", `/api/bots/${stock.id}`, { section: "Finance" });
  const [shelves, books] = [await makes("gil", stock, "shelves"), await makes("gil", ledger, "books")];
  await ok("ada", "PATCH", `/api/bots/${stock.id}`, { section: "" });
  expect([await isOn("shelves"), await isOn("books")]).toEqual([false, true]);
  expect(await calls(shelves)).toEqual(PAUSED);
  expect((await calls(books)).status).toBe(202);
  await completes(books, 1);
  await ok("ada", "PUT", "/api/sidebar-sections/members?section=Finance", { people: [] });
  expect(await isOn("books")).toBe(false);
  expect(await calls(books)).toEqual(PAUSED);
}, hostTimeout(120_000));

it("goes on when an Admin moves it to a bot its maker can't use: theirs if they write what it does, nobody's if they only turn it on", async () => {
  const vault = await made("Vault");
  await share(helpdesk, { people: { [email("eve")]: "edit" } });
  const [written, turnedOn, moved] = [await makes("eve", helpdesk, "written"), await makes("eve", helpdesk, "turned on"), await makes("eve", helpdesk, "moved")];
  await ok("ada", "PATCH", `/api/webhooks/${written.id}`, { botId: vault.id, prompt: "Look at the vault", enabled: true });
  await ok("ada", "PATCH", `/api/webhooks/${turnedOn.id}`, { botId: vault.id, enabled: true });
  await ok("ada", "PATCH", `/api/webhooks/${moved.id}`, { botId: vault.id });
  for (const hook of [written, turnedOn]) {
    expect((await calls(hook)).status, hook.name).toBe(202);
    await completes(hook, 1);
  }
  expect(await calls(moved), "still Eve's").toEqual(PAUSED);
  const saved = JSON.parse(readFileSync(join(team.home, ".openmausbot", "webhooks.json"), "utf8")) as { webhooks: Array<{ id: string; maker?: string }> };
  const makerOf = (hook: Hook) => saved.webhooks.find(({ id }) => id === hook.id)!.maker;
  expect([makerOf(written), makerOf(turnedOn)]).toEqual([personKey({ id: "", email: email("ada") }), undefined]);
}, hostTimeout(240_000));

it("goes on when nobody is recorded for it, as a webhook from before makers were kept, across a restart", async () => {
  await share(helpdesk, { people: { [email("eve")]: "edit" } });
  const [older, mine] = [await makes("eve", helpdesk, "older"), await makes("eve", helpdesk, "mine")];
  const file = join(team.home, ".openmausbot", "webhooks.json");
  expect(existsSync(file)).toBe(true);
  const saved = JSON.parse(readFileSync(file, "utf8")) as { webhooks: Array<Record<string, unknown>> };
  delete saved.webhooks.find((hook) => hook.id === older.id)!.maker;
  writeFileSync(file, JSON.stringify(saved));
  await team.relaunch();
  await share(helpdesk, { people: { [email("eve")]: null } });
  expect((await calls(older)).status).toBe(202);
  await completes(older, 1);
  expect(await isOn("older")).toBe(true);
  expect(await calls(mine), "hers from before the restart").toEqual(PAUSED);
}, hostTimeout(240_000));
