// A healthy Team Cloud coming from a version that wrote no `owners-complete`: nothing it shows to anyone changes, also
// where a conversation never had an entry because nobody opened it here.
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const PEOPLE = { olive: { email: "olive@acme.test", role: "owner" }, ana: { email: "ana@acme.test", role: "member" }, bob: { email: "bob@acme.test", role: "member" } } as const;
type Who = keyof typeof PEOPLE;
const EVERYONE = Object.keys(PEOPLE) as Who[];
const MARKER = "owners-complete";

let fx: CloudSendFixture, team: CloudTeamFixture;
const tokens = {} as Record<Who, string>;
const data = (name: string) => join(team.home, ".openmausbot", name);
const starters = () => data("thread-starters.json");
const entries = () => JSON.parse(readFileSync(starters(), "utf8")) as Record<string, string>;
const as = (who: Who, method: string, path: string, body?: unknown) => team.as(tokens[who], method, path, body);
const readers = async (threadId: string): Promise<Who[]> => {
  const statuses = await Promise.all(EVERYONE.map(async (who) => (await as(who, "GET", `/api/threads/${threadId}/messages?limit=50`)).status));
  return EVERYONE.filter((_, n) => statuses[n] === 200);
};
async function say(who: Who, bot: string, threadId: string): Promise<void> {
  const lines = async () => ((await as(who, "GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as unknown[]).length;
  const before = await lines();
  expect((await as(who, "POST", `/api/bots/${bot}/messages`, { text: `${who} says hello`, threadId })).status).toBe(202);
  await vi.waitFor(async () => expect(await lines()).toBeGreaterThanOrEqual(before + 2), { timeout: hostTimeout(20_000), interval: 100 });
}
const makeBot = async (name: string) => (await as("olive", "POST", "/api/bots", { name, visibility: "everyone" })).body.bot as { id: string; threadId: string };
const open = async (who: Who, bot: string) => { const id = (await as(who, "POST", `/api/bots/${bot}/tasks`, { title: "Mine" })).body.task.threadId as string; await say(who, bot, id); return id; };
const mainOf = async (bot: string) => ((await as("olive", "GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; threadId: string }>).find((one) => one.id === bot)!.threadId;
const deleteChat = async (bot: string, threadId: string) => expect((await as("olive", "DELETE", `/api/bots/${bot}/tasks/${threadId}`)).status).toBe(200);
/** The file as a version with a limit leaves it, with only these entries when given. */
const asOlder = (keep = Object.entries(entries()).filter(([key]) => key !== MARKER)) => writeFileSync(starters(), JSON.stringify(Object.fromEntries(keep)));
const ownerRows = () => readdirSync(data("admin-activity")).flatMap((name) => readFileSync(join(data("admin-activity"), name), "utf8").trim().split("\n")).filter((line) => line.includes('"owners.')).map((line) => (JSON.parse(line) as { action: string }).action);

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-healthy-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-healthy", name: "Acme" } });
  team = fx.team!;
  for (const who of EVERYONE) tokens[who] = (await team.pair(PEOPLE[who])).token!;
}, hostTimeout(240_000));

afterAll(async () => { await fx?.close(); });

it("with no file, as only bots' first conversations were ever used", async () => {
  const bot = await makeBot("First");
  await say("ana", bot.id, bot.threadId);
  rmSync(starters());
  await team.relaunch();
  expect(await readers(bot.threadId)).toEqual(EVERYONE);
  expect(Object.keys(entries())[0]).toBe(MARKER);
  expect(ownerRows()).toEqual([]);
}, hostTimeout(120_000));

it("where a bot's last conversation was deleted before anyone opened one, and an archived one is opened again", async () => {
  const alone = await makeBot("Alone"), kept = await makeBot("Kept"), desk = await makeBot("Desk");
  await deleteChat(alone.id, alone.threadId);
  const fresh = await mainOf(alone.id);
  expect(fresh).not.toBe(alone.threadId);
  await say("ana", alone.id, fresh);
  await say("bob", alone.id, fresh);
  await say("ana", desk.id, desk.threadId);
  const second = (await as("olive", "POST", `/api/bots/${kept.id}/tasks`, { title: "For a moment" })).body.task.threadId as string;
  const archive = async (archivedAt: number | null) => expect((await as("olive", "PATCH", `/api/bots/${kept.id}/tasks/${kept.threadId}`, { archivedAt })).status).toBe(200);
  await archive(Date.now());
  await deleteChat(kept.id, second);
  expect(await mainOf(kept.id), "the archived one, not a fresh one").toBe(kept.threadId);
  await archive(null);
  await say("ana", kept.id, kept.threadId);
  const mine = await open("ana", desk.id);
  expect(entries()).not.toHaveProperty(fresh);
  asOlder();
  await team.relaunch();
  for (const chat of [fresh, desk.threadId, kept.threadId]) expect(await readers(chat)).toEqual(EVERYONE);
  expect(await readers(mine)).toEqual(["ana"]);
  expect(Object.keys(entries())[0]).toBe(MARKER);
  expect(ownerRows()).toEqual([]);
}, hostTimeout(120_000));

it("where a good file is put back after a wait, with the broken one's copy still beside it", async () => {
  const bot = await makeBot("Pay"), salary = await open("ana", bot.id), spare = await makeBot("Spare"), inbox = data("person-inbox.json");
  await deleteChat(spare.id, spare.threadId);
  const fresh = await mainOf(spare.id);
  await say("bob", spare.id, fresh);
  asOlder();
  const good = readFileSync(starters()), before = existsSync(inbox) ? readFileSync(inbox) : null;
  writeFileSync(starters(), "{ broken");
  writeFileSync(inbox, "{ broken");
  await team.relaunch();
  expect([await readers(salary), await readers(fresh)], "closed for now").toEqual([[], []]);
  expect(ownerRows()).toEqual(["owners.waiting"]);
  const since = await open("ana", bot.id);
  await team.relaunch();
  const later = await open("bob", bot.id);
  expect([await readers(since), await readers(later)], "a second wait").toEqual([["ana"], ["bob"]]);
  if (before) writeFileSync(inbox, before); else rmSync(inbox);
  writeFileSync(starters(), good);
  expect(readdirSync(data("")).some((name) => name.startsWith("thread-starters.json.unreadable-"))).toBe(true);
  await team.relaunch();
  expect([await readers(salary), await readers(fresh)]).toEqual([["ana"], EVERYONE]);
  expect([await readers(since), await readers(later)], "opened while the starts waited").toEqual([["ana"], ["bob"]]);
  expect(existsSync(`${starters()}.waiting`)).toBe(false);
  expect(ownerRows()).toEqual(["owners.waiting", "owners.waiting"]);
}, hostTimeout(120_000));

it("changes nothing more at the starts after a repair", async () => {
  const before = ownerRows().length;
  writeFileSync(starters(), "{ broken");
  await team.relaunch();
  await expect.poll(ownerRows).toHaveLength(before + 1);
  const decided = entries(), next = await makeBot("Next");
  await say("ana", next.id, next.threadId);
  await team.relaunch();
  expect(await readers(next.threadId)).toEqual(EVERYONE);
  expect(entries()).toMatchObject(decided);
  expect(ownerRows()).toHaveLength(before + 1);
}, hostTimeout(120_000));

it("where a computer's workspace was restored, whose conversations never had an entry", async () => {
  const made = (await fx.local("POST", "/api/bots", { name: "From home" })).body.bot as { id: string; threadId: string };
  const second = (await fx.local("POST", `/api/bots/${made.id}/tasks`, { title: "Second" })).body.task.threadId as string;
  for (const threadId of [made.threadId, second]) expect((await fx.local("POST", `/api/bots/${made.id}/messages`, { text: "Written at home", threadId })).status).toBe(202);
  await vi.waitFor(async () => expect(((await fx.local("GET", `/api/threads/${second}/messages?limit=50`)).body.messages as unknown[]).length).toBeGreaterThanOrEqual(2), { timeout: hostTimeout(20_000), interval: 100 });
  const password = "a long enough password";
  await vi.waitFor(async () => { const answer = await fx.local("POST", "/api/workspace-backup/export", { password }); expect(answer.status, JSON.stringify(answer.body)).toBe(200); }, { timeout: hostTimeout(30_000), interval: 500 });
  const archive = readdirSync(fx.desktopDataDir, { recursive: true }).map(String).find((name) => name.endsWith(".ombbackup"))!;
  const upload = await fetch(`${team.base}/api/workspace-backup/upload`, { method: "POST", headers: { ...fx.edge, authorization: `Bearer ${tokens.olive}` }, body: readFileSync(join(fx.desktopDataDir, archive)) });
  const uploaded = await upload.json() as { id: string };
  expect(upload.status, JSON.stringify(uploaded)).toBe(200);
  const staged = await as("olive", "POST", "/api/workspace-backup/preview", { id: uploaded.id, password });
  expect(staged.status, JSON.stringify(staged.body)).toBe(200);
  const restored = await as("olive", "POST", "/api/workspace-backup/restore", { id: staged.body.id, confirmation: "REPLACE" });
  expect(restored.status, JSON.stringify(restored.body)).toBe(200);
  await team.relaunch();
  for (const who of EVERYONE) tokens[who] = (await team.pair(PEOPLE[who])).token!;
  expect((await readers(second)).includes("olive"), JSON.stringify(entries())).toBe(true);
  expect(Object.keys(entries())).toContain(MARKER);
  expect(entries()).not.toHaveProperty(second);
}, hostTimeout(180_000));
