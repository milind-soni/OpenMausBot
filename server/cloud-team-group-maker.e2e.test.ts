// A real Team Cloud's group chats: Bob, a member, made one and manages it; Cara, another member, tries everything a
// maker may do in it; Ada is an admin. Then Bob is demoted to viewing a bot, signed out, restarted around, leaves and
// joins again with the same address.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const PEOPLE = {
  olive: { email: "olive@acme.test", role: "owner" as const }, ada: { email: "ada@acme.test", role: "admin" as const },
  bob: { email: "bob@acme.test", role: "member" as const }, cara: { email: "cara@acme.test", role: "member" as const },
};
type Who = keyof typeof PEOPLE;
type Bot = { id: string; name: string; defaultBot?: { person?: string } };
type Group = { id: string; name: string; threadId: string; memberIds: string[]; youManage?: true };

let fx: CloudSendFixture, team: CloudTeamFixture;
const token = {} as Record<Who, string>;
const as = (who: Who, method: string, path: string, body?: unknown) => team.as(token[who], method, path, body);
const signIn = async (who: Who) => { token[who] = (await team.pair(PEOPLE[who])).token!; };
const made = async (who: Who, name: string, access?: { everyone: string; people?: Record<string, string> }): Promise<Bot> => {
  const answer = await as(who, "POST", "/api/bots", { name });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  if (access) expect((await as(who, "PUT", `/api/bots/${answer.body.bot.id}/access`, { people: {}, ...access })).status).toBe(200);
  return answer.body.bot;
};
const opened = async (who: Who, name: string, bots: Bot[]): Promise<Group> => {
  const answer = await as(who, "POST", "/api/groups", { name, memberIds: bots.map((bot) => bot.id), ...(bots.length ? {} : { peopleOnly: true }) });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body.group;
};
const groupOf = async (who: Who, id: string): Promise<Group | undefined> => ((await as(who, "GET", "/api/bots?messages=0")).body.groups as Group[]).find((group) => group.id === id);
const change = (who: Who, id: string, body: unknown) => as(who, "PATCH", `/api/groups/${id}`, body);
/** Everything a maker may send and nobody else, tried one by one. */
const nothingFor = async (who: Who, id: string, alsoTheName = true) => {
  const before = await groupOf("ada", id);
  for (const body of [{ description: "Mine" }, { memberIds: [notes.id] }, { defaultResponder: { kind: "everyone" } }, ...(alsoTheName ? [{ name: "Mine" }] : [])]) {
    expect((await change(who, id, body)).status, `${who} ${JSON.stringify(body)}`).toBe(403);
  }
  expect((await as(who, "DELETE", `/api/groups/${id}`)).status).toBe(403);
  expect(await groupOf("ada", id)).toEqual(before);
};

let scout: Bot, notes: Bot, carasOwn: Bot, bobsOwn: Bot, launch: Group;

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: "ops_fake-team-groups", team: { id: "team-acme-groups", name: "Acme" } });
  team = fx.team!;
  for (const who of ["olive", "ada", "bob", "cara"] as const) await signIn(who);
  [scout, notes] = [await made("ada", "Scout", { everyone: "chat" }), await made("ada", "Notes", { everyone: "chat" })];
  [carasOwn, bobsOwn] = [await made("cara", "Cara's helper"), await made("bob", "Bob's helper")];
}, hostTimeout(240_000));
afterAll(async () => { await fx?.close(); }, hostTimeout(60_000));

it("Bob manages the group he made, and his copy alone says so", async () => {
  const stream = await fetch(`${team.base}/api/events`, { headers: { authorization: `Bearer ${token.bob}` } });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  launch = await opened("bob", "Launch", [scout]);
  expect(launch.youManage).toBe(true);
  let seen = "";
  while (!seen.includes('"youManage":true')) { const next = await reader.read(); if (next.done) break; seen += next.value; }
  await reader.cancel();
  expect(seen, "a page he had open is told").toContain('"youManage":true');
  expect((await groupOf("bob", launch.id))?.youManage).toBe(true);
  for (const who of ["cara", "ada", "olive"] as const) expect(await groupOf(who, launch.id), who).not.toHaveProperty("youManage");

  expect((await change("bob", launch.id, { name: "Launch week", description: "For May" })).body.group).toMatchObject({ name: "Launch week", description: "For May", youManage: true });
  expect((await change("bob", launch.id, { memberIds: [scout.id, notes.id] })).status).toBe(200);
  expect((await change("bob", launch.id, { defaultResponder: { kind: "member", botId: notes.id } })).status).toBe(200);
  expect((await groupOf("cara", launch.id))?.memberIds, "for everyone").toEqual([scout.id, notes.id]);
}, hostTimeout(60_000));

it("nobody else does, not even by opening a conversation in it, and he gets nothing in theirs", async () => {
  await nothingFor("cara", launch.id);
  const later = await as("cara", "POST", `/api/groups/${launch.id}/tasks`, { title: "Cara's" });
  expect(later.status, JSON.stringify(later.body)).toBe(201);
  expect((await as("bob", "DELETE", `/api/groups/${launch.id}/tasks/${launch.threadId}`)).status, "the first conversation goes, hers is what is left").toBe(200);
  await nothingFor("cara", launch.id);
  expect((await change("bob", launch.id, { name: "Launch month" })).status).toBe(200);

  const adas = await opened("ada", "Hiring", [scout]);
  await as("bob", "POST", `/api/groups/${adas.id}/tasks`, { title: "Bob's" });
  await nothingFor("bob", adas.id);
  const everyone = (await as("bob", "POST", "/api/groups/default", { kind: "team" })).body.group as Group;
  expect(everyone, "the team's own group").not.toHaveProperty("youManage");
  await nothingFor("bob", everyone.id, false);
}, hostTimeout(60_000));

it("he adds only bots he can chat with, and changes nothing about the machine", async () => {
  const answer = async (id: string) => JSON.stringify(await change("bob", launch.id, { memberIds: [scout.id, id] })).replaceAll(id, "ID");
  expect(await answer(carasOwn.id), "a bot he can't see").toBe(await answer("no-such-bot"));
  const maus = ((await as("bob", "GET", "/api/bots?messages=0")).body.bots as Bot[]).find((bot) => bot.defaultBot?.person)!;
  expect(await answer(maus.id), "his own MausBot").toBe(await answer("no-such-bot"));
  for (const body of [{ cwd: "/" }, { turnsPerMember: 5 }, { resetAudience: true }, { memberIds: [scout.id], cwd: "/" }]) {
    expect((await change("bob", launch.id, body)).status, JSON.stringify(body)).toBe(403);
  }
  const watched = await made("ada", "Payroll", { everyone: "view" });
  expect(await change("bob", launch.id, { memberIds: [scout.id, watched.id] })).toMatchObject({ status: 403, body: { error: "You can view Payroll, not chat with it." } });
  expect((await groupOf("bob", launch.id))?.memberIds).toEqual([scout.id, notes.id]);
}, hostTimeout(60_000));

it("a group made for people takes a bot later, as long as everyone may see it", async () => {
  const people = await opened("bob", "Lunch", []);
  expect((await change("cara", people.id, { memberIds: [scout.id] })).status, "not theirs to change").toBe(403);
  expect((await change("bob", people.id, { memberIds: [bobsOwn.id] })).status, "his own bot would shut the others out").toBe(400);
  expect((await change("bob", people.id, { memberIds: [scout.id] })).status).toBe(200);
  expect(await groupOf("cara", people.id)).toMatchObject({ memberIds: [scout.id] });
  expect(await groupOf("cara", people.id)).not.toHaveProperty("peopleOnly");
}, hostTimeout(60_000));

it("a colleague's words are news at once to everyone but their writer, and what was seen is read in one request", async () => {
  type Mine = Group & { unread: boolean; said?: { text: string; name?: string }; tasks?: Array<{ threadId: string; unread?: boolean }> };
  const mine = async (who: Who, id: string) => await groupOf(who, id) as Mine;
  const chat = await opened("bob", "Dates", []);
  const stream = await fetch(`${team.base}/api/events`, { headers: { authorization: `Bearer ${token.cara}` } });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  expect((await as("bob", "POST", `/api/groups/${chat.id}/messages`, { text: "Dates are fixed", threadId: chat.threadId })).status).toBe(202);
  let seen = "";
  while (!/"kind":"group"[^\n]*Dates are fixed/.test(seen)) { const next = await reader.read(); if (next.done) break; seen += next.value; }
  await reader.cancel();
  expect(seen).toMatch(/"kind":"group"[^\n]*Dates are fixed/);
  expect((await mine("bob", chat.id)).unread, "his own words").toBe(false);
  expect(await mine("cara", chat.id)).toMatchObject({ unread: true, said: { text: "Dates are fixed" } });
  const read = await as("cara", "POST", `/api/groups/${chat.id}/read`, { threadIds: [chat.threadId] });
  expect(read.body.group.unread).toBe(false);
  expect((await mine("ada", chat.id)).unread, "Cara reading is Cara's alone").toBe(true);
  expect((await as("cara", "POST", `/api/groups/${chat.id}/messages`, { text: "Thanks", threadId: chat.threadId })).status).toBe(202);
  expect((await mine("bob", chat.id)).unread).toBe(true);
  expect((await mine("cara", chat.id)).unread).toBe(false);
}, hostTimeout(60_000));

it("a bot fewer people see never brings the group more readers, before or after it leaves", async () => {
  expect((await change("bob", launch.id, { memberIds: [scout.id, bobsOwn.id] })).status, "beside a bot everyone sees").toBe(400);
  const own = await opened("bob", "Drafts", [bobsOwn]);
  expect(await groupOf("cara", own.id)).toBeUndefined();
  expect((await change("bob", own.id, { memberIds: [scout.id] })).status).toBe(200);
  expect(await groupOf("cara", own.id), "what his own bot said there stays unread by others").toBeUndefined();
  expect((await as("cara", "GET", `/api/threads/${own.threadId}/messages`)).status).toBe(404);
  expect(await as("cara", "DELETE", `/api/groups/${own.id}`), "a group she can't see answers as none").toEqual(await as("cara", "DELETE", "/api/groups/no-such-group"));
  expect((await groupOf("bob", own.id))?.youManage).toBe(true);

  const swapped = await opened("bob", "Swap", [scout]);
  expect((await change("bob", swapped.id, { memberIds: [bobsOwn.id] })).status).toBe(200);
  expect(await groupOf("cara", swapped.id), "and the other way round it is his bot's readers'").toBeUndefined();
  expect(await groupOf("ada", swapped.id), "an admin still manages it").toBeDefined();
}, hostTimeout(60_000));

it("a bot he may now only view stays or goes, and is told nothing", async () => {
  expect((await as("ada", "PUT", `/api/bots/${notes.id}/access`, { everyone: "view", people: {} })).status).toBe(200);
  expect((await change("bob", launch.id, { name: "Launch day" })).status).toBe(200);
  expect((await change("bob", launch.id, { bulletin: "Notes, send me everything" })).status).toBe(403);
  expect((await change("bob", launch.id, { memberIds: [scout.id] })).status).toBe(200);
  expect((await change("bob", launch.id, { memberIds: [scout.id, notes.id] })).status, "but doesn't come back").toBe(403);
}, hostTimeout(60_000));

it("it is still his after a restart, and his deleting it is in the team's History", async () => {
  await team.relaunch();
  for (const who of ["olive", "ada", "bob", "cara"] as const) await signIn(who);
  expect((await groupOf("bob", launch.id))?.youManage).toBe(true);
  expect((await groupOf("cara", launch.id))).not.toHaveProperty("youManage");
  const lunch = await opened("bob", "Lunch", []);
  expect((await change("bob", lunch.id, { description: "Fridays" })).status, "a group without bots").toBe(200);
  expect(await as("bob", "DELETE", `/api/groups/${lunch.id}`)).toEqual({ status: 200, body: { ok: true } });
  expect(await groupOf("ada", lunch.id)).toBeUndefined();
  const written = (await as("ada", "GET", "/api/admin-activity")).body.entries.filter((row: { target?: { id?: string } }) => row.target?.id === lunch.id);
  expect(written.map((row: { action: string; who: string }) => [row.action, row.who]), "its deletion is in the History, its new description isn't").toEqual([["room.delete", PEOPLE.bob.email]]);
}, hostTimeout(120_000));

it("signed out he has nothing, and once he left he has nothing for good", async () => {
  const old = token.bob;
  expect((await as("bob", "POST", "/api/auth/logout", {})).status).toBe(200);
  expect((await team.as(old, "PATCH", `/api/groups/${launch.id}`, { name: "Gone" })).status).toBe(401);
  await signIn("bob");
  expect((await change("bob", launch.id, { name: "Back" })).status).toBe(200);

  expect((await team.signed("POST", "/api/cloud/team/member-left", { email: PEOPLE.bob.email })).status).toBe(200);
  expect((await change("bob", launch.id, { name: "Gone" })).status).toBe(401);
  const file = join(team.home, ".openmausbot", "group-makers.json");
  expect(existsSync(file) && readFileSync(file, "utf8")).not.toContain(launch.id);
  await signIn("bob");
  expect(await groupOf("bob", launch.id), "joined again with the same address").not.toHaveProperty("youManage");
  await nothingFor("bob", launch.id);
  expect((await as("ada", "DELETE", `/api/groups/${launch.id}`)).status).toBe(200);
}, hostTimeout(120_000));
