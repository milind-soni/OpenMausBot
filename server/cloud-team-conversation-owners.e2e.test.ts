// A real Team Cloud whose record of who opened each conversation was lost, in each way that can happen: nobody reads a
// private chat they could not read before, its own person still does, and what nobody can prove is closed to everyone.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const PEOPLE = { olive: { email: "olive@acme.test", role: "owner" }, ana: { email: "ana@acme.test", role: "member" }, bob: { email: "bob@acme.test", role: "member" } } as const;
type Who = keyof typeof PEOPLE;
const EVERYONE = Object.keys(PEOPLE) as Who[];
const SALARY = "Ana's private salary words";

let fx: CloudSendFixture, team: CloudTeamFixture, bot = "", main = "", salary = "", shared = "", empty = "", routine = "", hers = "";
const tokens = {} as Record<Who, string>;
const as = (who: Who, method: string, path: string, body?: unknown) => team.as(tokens[who], method, path, body);
const starters = () => join(team.home, ".openmausbot", "thread-starters.json");
const entries = () => JSON.parse(readFileSync(starters(), "utf8")) as Record<string, string>;
const readers = async (threadId: string): Promise<Who[]> => {
  const statuses = await Promise.all(EVERYONE.map(async (who) => (await as(who, "GET", `/api/threads/${threadId}/messages?limit=50`)).status));
  return EVERYONE.filter((_, n) => statuses[n] === 200);
};
async function say(who: Who, threadId: string, text: string): Promise<void> {
  const lines = async () => ((await as(who, "GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as unknown[]).length;
  const before = await lines();
  expect((await as(who, "POST", `/api/bots/${bot}/messages`, { text, threadId })).status).toBe(202);
  await vi.waitFor(async () => expect(await lines()).toBeGreaterThanOrEqual(before + 2), { timeout: hostTimeout(20_000), interval: 100 });
}
async function open(who: Who, title: string, text?: string): Promise<string> {
  const made = await as(who, "POST", `/api/bots/${bot}/tasks`, { title });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  if (text) await say(who, made.body.task.threadId, text);
  return made.body.task.threadId;
}
async function expectNothingOpened(): Promise<void> {
  expect(await readers(salary), "Ana's private chat").toEqual(["ana"]);
  expect(await readers(shared), "the chat Ana shared with Bob").toEqual(["ana", "bob"]);
  expect(await readers(main), "the bot's first chat, where two people wrote").toEqual(EVERYONE);
  for (const who of ["olive", "bob"] as const) {
    expect(JSON.stringify((await as(who, "GET", `/api/search?q=${encodeURIComponent("salary words")}`)).body), who).not.toContain(SALARY);
    expect(JSON.stringify((await as(who, "GET", "/api/bots?messages=0")).body), who).not.toContain(salary);
  }
}
const routineOn = (id = routine) => (JSON.parse(readFileSync(join(team.home, ".openmausbot", "routines.json"), "utf8")) as { routines: Array<{ id: string; enabled: boolean }> }).routines.find((one) => one.id === id)?.enabled;
const activity = (action: string) => {
  const dir = join(team.home, ".openmausbot", "admin-activity");
  return readdirSync(dir).flatMap((name) => readFileSync(join(dir, name), "utf8").trim().split("\n")).map((line) => JSON.parse(line) as { action: string; after?: Record<string, unknown> }).filter((row) => row.action === action).at(-1)?.after;
};

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-owners-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-owners", name: "Acme", alone: true } });
  team = fx.team!;
  for (const who of EVERYONE) tokens[who] = (await team.pair(PEOPLE[who])).token!;
  const made = await as("olive", "POST", "/api/bots", { name: "Scout", visibility: "everyone" });
  bot = made.body.bot.id; main = made.body.bot.threadId;
  await say("ana", main, "Hello team");
  await say("bob", main, "Hello Ana");
  salary = await open("ana", "Salary", SALARY);
  shared = await open("ana", "Launch", "The launch plan");
  expect((await as("ana", "POST", `/api/bots/${bot}/tasks/${shared}/share`, { with: { email: PEOPLE.bob.email } })).status).toBe(200);
  empty = await open("ana", "Nobody wrote here yet");
  const created = await as("ana", "POST", "/api/routines", { name: "Pay check", prompt: "Check this week's pay.", botId: bot, resultsThreadId: empty, schedule: { type: "daily", time: "09:00" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  routine = created.body.routine.id;
  hers = (await as("ana", "POST", "/api/routines", { name: "Salary check", prompt: "Check.", botId: bot, resultsThreadId: salary, schedule: { type: "daily", time: "09:00" } })).body.routine.id;
}, hostTimeout(240_000));

afterAll(async () => { await fx?.close(); });

it("changes nothing while the record is whole, but notes that it is", async () => {
  expect(routineOn()).toBe(true);
  const before = entries();
  await team.relaunch();
  expect(entries()).toEqual(before);
  expect(Object.keys(before)[0]).toBe("owners-complete");
  await expectNothingOpened();
  expect(await readers(empty)).toEqual(["ana"]);
}, hostTimeout(120_000));

it("while another record can't be read, closes what has no owner on record, stops no routine for good and refuses to hand a chat over", async () => {
  const dan = "dan@acme.test", lent = await open("ana", "Lent", "For Dan");
  const eve = "eve@acme.test", token = (await team.pair({ email: eve, role: "member" })).token!;
  const leave = (email: string) => team.signed("POST", "/api/cloud/team/member-left", { email });
  await team.pair({ email: dan, role: "member" });
  const hidden = (await team.as(token, "POST", `/api/bots/${bot}/tasks`, { title: "Eve's own" })).body.task.threadId as string;
  expect((await team.as(token, "POST", "/api/team/direct", { peer: PEOPLE.ana.email, text: "Just between us", nonce: randomUUID() })).status).toBe(200);
  const withEve = async () => (await as("ana", "GET", "/api/team/direct")).body.chats as Array<{ email: string }>;
  const savedLines = () => {
    const db = new DatabaseSync(join(team.home, ".openmausbot", "team-direct", "messages.sqlite"), { readOnly: true });
    try { return db.prepare("SELECT text FROM messages").all().map((row) => row.text); } finally { db.close(); }
  };
  expect((await as("ana", "POST", `/api/bots/${bot}/tasks/${lent}/share`, { with: { email: dan } })).status).toBe(200);
  const good = readFileSync(starters(), "utf8"), inbox = join(team.home, ".openmausbot", "person-inbox.json"), before = existsSync(inbox) ? readFileSync(inbox) : null;
  writeFileSync(starters(), "{ broken");
  writeFileSync(inbox, "{ broken");
  await team.relaunch();
  await expect.poll(() => activity("owners.waiting")).toMatchObject({ closed: expect.any(Number) });
  for (const chat of [salary, shared, empty]) expect((await readers(chat)).includes("olive"), chat).toBe(false);
  expect(await readers(salary), "for now not even hers").toEqual([]);
  expect((await leave(dan)).status, "his share can't be handed over yet").toBe(500);
  expect((await leave(eve)).status, "nor her private chat be told from others' yet").toBe(500);
  expect((await team.as(token, "GET", "/api/team/direct")).status, "her session has ended all the same").toBe(401);
  expect(await withEve(), "her direct messages wait for that leave").toMatchObject([{ email: eve }]);
  expect(savedLines()).toEqual(["Just between us"]);
  await new Promise((resolve) => setTimeout(resolve, 6_000));
  expect([routineOn(), routineOn(hers)], "after the scheduler has looked").toEqual([true, true]);
  expect(readFileSync(starters(), "utf8")).toBe("{ broken");
  if (before) writeFileSync(inbox, before); else rmSync(inbox);
  writeFileSync(starters(), good);
  await team.relaunch();
  expect((await leave(eve)).body, "asked again: her one chat goes with her").toMatchObject({ ok: true, chats: 1 });
  expect(await withEve()).toEqual([]);
  expect(savedLines(), "erased, not only hidden").toEqual([]);
  expect(entries()[hidden]).toBeDefined();
  expect(JSON.stringify((await as("olive", "GET", "/api/bots?messages=0")).body)).not.toContain(hidden);
}, hostTimeout(120_000));

it("keeps every private chat private when the record is broken, and gives a closed one back from a copy", async () => {
  const good = readFileSync(starters(), "utf8");
  writeFileSync(starters(), "{ broken");
  await team.relaunch();
  await expectNothingOpened();
  expect(await readers(empty), "nothing proves whose it is").toEqual([]);
  await expect.poll(() => activity("owners.close")).toMatchObject({ closed: expect.any(Number) });
  await expect.poll(routineOn, { timeout: hostTimeout(40_000), message: "a routine living in a closed chat is switched off" }).toBe(false);
  expect(routineOn(hers), "one living in a chat that found its owner").toBe(true);
  await open("bob", "Bob's new one", "Hi");
  await team.relaunch();
  await expectNothingOpened();
  writeFileSync(join(team.home, ".openmausbot", "thread-starters.restore.json"), good);
  await team.relaunch();
  expect(await readers(empty)).toEqual(["ana"]);
  await team.relaunch();
  await expectNothingOpened();
  expect(await readers(empty), "and it stays hers").toEqual(["ana"]);
}, hostTimeout(240_000));

it("keeps them private when the record is missing", async () => {
  rmSync(starters());
  await team.relaunch();
  await expectNothingOpened();
}, hostTimeout(120_000));

it("keeps them private when an older version had filled the record and dropped the oldest", async () => {
  const filler = Object.fromEntries(Array.from({ length: 50_000 }, (_, n) => [`old-${n}`, `p_${randomBytes(16).toString("base64url")}`]));
  writeFileSync(starters(), JSON.stringify(filler));
  await team.relaunch();
  await expectNothingOpened();
}, hostTimeout(120_000));

it("decides nothing while any shares file can't be read, the kept copy too, and then counts what every one of them shares", async () => {
  const shares = join(team.home, ".openmausbot", "conversation-shares.json"), kept = `${shares}.unreadable`;
  const lent = await open("ana", "Lent", "For Bob"), gus = "gus@acme.test";
  await team.pair({ email: gus, role: "member" });
  expect((await as("ana", "POST", `/api/bots/${bot}/tasks/${lent}/share`, { with: { email: PEOPLE.bob.email } })).status).toBe(200);
  const { [lent]: since, ...earlier } = JSON.parse(readFileSync(shares, "utf8")) as Record<string, unknown>;
  const current = JSON.stringify({ [lent]: since });
  const waits = async (files: string[], sharedNow: string) => {
    writeFileSync(shares, sharedNow);
    await team.relaunch();
    await expect.poll(() => activity("owners.waiting")).toMatchObject({ unreadable: files });
    expect([await readers(salary), await readers(shared), await readers(empty)]).toEqual([[], [], []]);
    expect((await team.signed("POST", "/api/cloud/team/member-left", { email: gus })).status).toBe(500);
    expect([starters(), shares, kept].map((file) => readFileSync(file, "utf8")), "nothing is written").toEqual(["{ broken", sharedNow, "{ broken too"]);
  };
  writeFileSync(starters(), "{ broken");
  writeFileSync(kept, "{ broken too");
  await waits(["conversation-shares.json", "conversation-shares.json.unreadable"], "{ broken as well");
  await waits(["conversation-shares.json.unreadable"], current);
  writeFileSync(kept, JSON.stringify(earlier));
  await team.relaunch();
  await expectNothingOpened();
  expect(await readers(lent), "shared since").toEqual(["ana", "bob"]);
  expect(existsSync(kept)).toBe(false);
  expect(Object.keys(entries())[0], "decided for good").toBe("owners-complete");
}, hostTimeout(240_000));

const saved = <T>(name: string) => JSON.parse(readFileSync(join(team.home, ".openmausbot", name), "utf8")) as T;
/** The runs of a routine or a webhook that ended and said how. */
const ended = (id: string) => saved<{ runs: Array<{ routineId: string; status: string; threadId: string; resultsThreadId: string; report?: unknown }> }>("routines.json").runs.filter((run) => run.routineId === id && run.status === "completed" && run.report);

it("a webhook goes on in new chats, which everybody reads, once those it reports, posts or works in are closed", async () => {
  type Hook = { id: string; endpointId: string; resultsThreadId?: string };
  const makes = async (body: Record<string, unknown>): Promise<Hook> => {
    const made = await as("olive", "POST", "/api/webhooks", { botId: bot, ...body });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.webhook;
  };
  const orders = await makes({ name: "Orders", prompt: "Look at the order", sameConversation: true }), feed = await makes({ name: "Feed", prompt: "", delivery: "post" });
  const call = async (hook: Hook) => {
    const { credential } = (await as("olive", "GET", `/api/webhooks/${hook.id}/address`)).body;
    const receiver = team.base.replace(/:(\d+)$/, (_: string, port: string) => `:${Number(port) + 1}`);
    const answer = await fetch(`${receiver}/hooks/${hook.endpointId}/${encodeURIComponent(credential.secret)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "A new order" }) });
    expect(answer.status, await answer.text()).toBe(202);
  };
  /** Both are called once more: the chats the one worked and reported in, and where the other posted. */
  const called = async () => {
    const before = ended(orders.id).length;
    await call(orders);
    await call(feed);
    await expect.poll(() => ended(orders.id).length, { timeout: hostTimeout(30_000) }).toBe(before + 1);
    const { threadId: work, resultsThreadId: results } = ended(orders.id).at(-1)!;
    return { work, results, posts: saved<{ webhooks: Hook[] }>("webhooks.json").webhooks.find((one) => one.id === feed.id)!.resultsThreadId! };
  };
  const readBy = async (chats: Record<string, string>) => Object.fromEntries(await Promise.all(Object.entries(chats).map(async ([name, chat]) => [name, await readers(chat)] as const)));
  const read = { work: EVERYONE, results: EVERYONE, posts: EVERYONE }, closed = { work: [], results: [], posts: [] };

  const first = await called();
  expect(await readBy(first)).toEqual(read);
  writeFileSync(starters(), "{ broken");
  await team.relaunch();
  expect(await readBy(first), "its run proves whose the one it worked in is").toEqual({ ...closed, work: EVERYONE });
  const second = await called();
  expect(second.work).toBe(first.work);
  expect(await readBy(second)).toEqual(read);
  expect(await called(), "and it keeps those").toEqual(second);

  const inbox = join(team.home, ".openmausbot", "person-inbox.json"), before = existsSync(inbox) ? readFileSync(inbox) : null;
  writeFileSync(starters(), "{ broken");
  writeFileSync(inbox, "{ broken");
  await team.relaunch();
  expect(await readBy(second), "for now").toEqual(closed);
  const third = await called();
  expect(await readBy(third)).toEqual(read);
  if (before) writeFileSync(inbox, before); else rmSync(inbox);
  await team.relaunch();
  expect(await readBy(third), "made while a start waited").toEqual(read);
  expect(await called()).toEqual(third);
}, hostTimeout(240_000));

it("a routine that keeps one conversation starts another once that one is closed", async () => {
  const made = await as("olive", "POST", "/api/routines", { name: "Look again", prompt: "Look again.", botId: bot, resultsThreadId: main, sameConversation: true, schedule: { type: "daily", time: "09:00" } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const works = async (): Promise<string> => {
    const { id } = made.body.routine, before = ended(id).length;
    expect((await as("olive", "POST", `/api/routines/${id}/run`, {})).status).toBeLessThan(300);
    await expect.poll(() => ended(id).length, { timeout: hostTimeout(30_000) }).toBe(before + 1);
    return ended(id).at(-1)!.threadId;
  };
  const first = await works();
  expect(await works()).toBe(first);
  expect(await readers(first)).toEqual(EVERYONE);
  writeFileSync(starters(), "{ broken");
  await team.relaunch();
  expect(await readers(first)).toEqual([]);
  const next = await works();
  expect(await readers(next)).toEqual(EVERYONE);
  expect(await works()).toBe(next);
}, hostTimeout(120_000));

it("lets someone leave while some chats are closed, deletes theirs, keeps the closed ones and says how many", async () => {
  expect(await readers(empty)).toEqual([]);
  expect((await team.signed("POST", "/api/cloud/team/member-left", { email: PEOPLE.bob.email })).status).toBe(200);
  await expect.poll(() => activity("member.left")).toMatchObject({ closedConversations: expect.any(Number) });
  expect(readFileSync(join(team.home, ".openmausbot", "thread-starters.json"), "utf8")).toContain(empty);
  expect((await as("ana", "GET", `/api/threads/${salary}/messages?limit=50`)).status).toBe(200);
}, hostTimeout(120_000));
