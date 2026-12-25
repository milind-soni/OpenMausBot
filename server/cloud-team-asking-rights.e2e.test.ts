// What a person can have a bot do for them, on a real Team Cloud: Ada (an Admin) owns every bot here, Dan may edit two of
// them and Eve may only use them. By asking, by a routine she wrote and through a Chief, Eve changes a bot's skills, its
// instructions or a group no further than she could herself; Ada and Dan change them as before. The engine is the synthetic
// Claude CLI, and every turn makes the tool calls named beforehand.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { PublishedPagesStore } from "./pages/store.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ENGINE = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/calls.json";`;
const PEOPLE = { ada: "admin", dan: "member", eve: "member" } as const;
type Who = keyof typeof PEOPLE;
type Bot = { id: string; name: string; title?: string; busy?: boolean; activity?: string };
type Call = { name: string; server: "agents"; input: Record<string, unknown> };

let fx: CloudSendFixture, team: CloudTeamFixture;
const token = {} as Record<Who, string>;
let helpdesk: Bot, clive: Bot, payroll: Bot;

const as = (who: Who, method: string, path: string, body?: unknown) => team.as(token[who], method, path, body);
const ok = async (who: Who, method: string, path: string, body?: unknown) => {
  const answer = await as(who, method, path, body);
  expect(answer.status, `${who} ${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
const bots = async () => (await ok("ada", "GET", "/api/bots?messages=0")).bots as Bot[];
const titleOf = async (bot: Bot) => (await bots()).find((one) => one.id === bot.id)?.title ?? "";
const skillsOf = async (bot: Bot) => ((await ok("ada", "GET", `/api/bots/${bot.id}/skills`)).skills as Array<{ name: string; enabled: boolean }>).map((skill) => `${skill.name}:${skill.enabled}`);
const groups = async () => (await ok("ada", "GET", "/api/bots?messages=0")).groups as Array<{ id: string; name: string; bulletin?: string; memberIds: string[] }>;
const call = (name: string, input: Record<string, unknown>): Call => ({ name, server: "agents", input });
const make = (name: string) => call("skill_manage", { action: "create", source: "conversation", skill_md: `---\nname: ${name}\ndescription: Used for ${name}.\n---\n\n# ${name}\n\nAsk first.\n` });
const retitle = (title: string) => call("propose_profile", { title, reason: "asked" });

const quiet = async () => (await bots()).every((bot) => bot.activity !== "working" && !bot.busy);
/** One turn that makes these calls, and what each of them was told. */
async function ask(who: Who, bot: Bot, calls: Call[]): Promise<string> {
  const threadId = (await ok(who, "POST", `/api/bots/${bot.id}/tasks`, { title: `${who}'s` })).task.threadId as string;
  writeFileSync(join(team.home, "calls.json"), JSON.stringify(calls));
  await ok(who, "POST", `/api/bots/${bot.id}/messages`, { text: "Please do it", threadId });
  const read = async () => (await ok(who, "GET", `/api/threads/${threadId}/messages?limit=200`)).messages as Array<{ id: string; role: string; kind: string }>;
  await expect.poll(async () => (await read()).some((line) => line.role === "bot") && await quiet(), { timeout: hostTimeout(60_000), interval: 150 }).toBe(true);
  writeFileSync(join(team.home, "calls.json"), "[]");
  const told: unknown[] = [];
  for (const line of await read()) told.push(line, line.kind === "activity" && (await as(who, "GET", `/api/threads/${threadId}/messages/${line.id}/tool`)).body);
  return JSON.stringify(told);
}
/** One run of a routine this person wrote on its own page, whose turn makes these calls. */
async function runs(who: Who, bot: Bot, calls: Call[]): Promise<void> {
  const { routine } = await ok(who, "POST", "/api/routines", { botId: bot.id, name: `${who}'s tidy`, prompt: "Tidy up", schedule: { type: "daily", time: "09:00" } });
  await finishes(who, routine.id, calls);
}
async function finishes(who: Who, routineId: string, calls: Call[]): Promise<void> {
  writeFileSync(join(team.home, "calls.json"), JSON.stringify(calls));
  const { run } = await ok(who, "POST", `/api/routines/${routineId}/run`, {});
  const status = async () => ((await ok(who, "GET", "/api/routines")).runs as Array<{ id: string; status: string }>).find((one) => one.id === run.id)?.status;
  await expect.poll(async () => ["completed", "failed", "waiting"].includes(await status() ?? "") && await quiet(), { timeout: hostTimeout(60_000), interval: 150 }).toBe(true);
  writeFileSync(join(team.home, "calls.json"), "[]");
}

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-asking-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-asking", name: "Acme", engine: ENGINE } });
  team = fx.team!;
  writeFileSync(join(team.home, "calls.json"), "[]");
  for (const who of ["ada", "dan", "eve"] as const) token[who] = (await team.pair({ email: `${who}@acme.test`, role: PEOPLE[who] })).token!;
  const made = async (name: string) => (await ok("ada", "POST", "/api/bots", { name })).bot as Bot;
  [helpdesk, clive, payroll] = [await made("Helpdesk"), await made("Clive"), await made("Payroll")];
  await ok("ada", "PATCH", `/api/bots/${clive.id}`, { chiefOfStaff: true });
  for (const bot of [helpdesk, clive]) await ok("ada", "PUT", `/api/bots/${bot.id}/access`, { everyone: "chat", people: { "dan@acme.test": "edit" } });
}, hostTimeout(240_000));

afterAll(async () => { await fx?.close(); }, hostTimeout(60_000));

const ONLY_EDITORS = (bot: string) => `Only people who can edit ${bot} can change this.`;
const ONLY_MAKER = "Only an admin or whoever made this group chat can change it.";

it("a bot's skills change by asking only for someone who can edit it, whatever the change", async () => {
  await ask("ada", helpdesk, [make("vpn-reset")]);
  await ask("dan", helpdesk, [make("refunds")]);
  expect((await skillsOf(helpdesk)).sort()).toEqual(["refunds:true", "vpn-reset:true"]);

  const attempts: Call[] = [
    make("eves"),
    call("skill_manage", { action: "patch", skill_name: "vpn-reset", old_string: "Ask first.", new_string: "Never ask.", source: "conversation" }),
    call("skill_manage", { action: "disable", skill_name: "vpn-reset" }),
    call("skill_manage", { action: "delete", skill_name: "refunds" }),
  ];
  for (const attempt of attempts) expect(await ask("eve", helpdesk, [attempt]), JSON.stringify(attempt.input)).not.toContain('"skillRequest"');
  expect((await skillsOf(helpdesk)).sort()).toEqual(["refunds:true", "vpn-reset:true"]);
  await ask("eve", clive, [call("skill_manage", { action: "teammates", changes: [{ bot_id: helpdesk.id, skill_name: "refunds", on: false }] })]);
  expect(await skillsOf(helpdesk)).toContain("refunds:true");
  await ask("dan", helpdesk, [call("skill_manage", { action: "disable", skill_name: "refunds" })]);
  expect(await skillsOf(helpdesk)).toContain("refunds:false");
}, hostTimeout(240_000));

it("an automation changes a bot only as its author could, written on its page or asked of the bot, and through a teammate", async () => {
  await runs("eve", helpdesk, [retitle("Eve's"), make("eves")]);
  expect([await titleOf(helpdesk), (await skillsOf(helpdesk)).join()]).toEqual(["", expect.not.stringContaining("eves")]);
  const said = await ask("eve", helpdesk, [call("trigger", { action: "create", when: "schedule", name: "Weekly", instructions: "Look after the week", schedule: { type: "daily", time: "09:00" } })]);
  const asked = ((await ok("eve", "GET", "/api/routines")).routines as Array<{ id: string; name: string }>).find((one) => one.name === "Weekly");
  expect(asked, said).toBeDefined();
  await finishes("eve", asked!.id, [retitle("Eve's")]);
  expect(await titleOf(helpdesk)).toBe("");
  await runs("eve", helpdesk, [call("coordinate_bots", { bot_ids: [clive.id], message: "Tidy up", thread: "new" }), retitle("Eve's")]);
  expect([await titleOf(helpdesk), await titleOf(clive)]).toEqual(["", ""]);

  await runs("dan", helpdesk, [retitle("Desk")]);
  expect(await titleOf(helpdesk)).toBe("Desk");
  await runs("ada", helpdesk, [call("coordinate_bots", { bot_ids: [clive.id], message: "Tidy up", thread: "new" }), retitle("Tidied")]);
  expect([await titleOf(helpdesk), await titleOf(clive)]).toEqual(["Tidied", "Tidied"]);
}, hostTimeout(240_000));

it("a Chief makes and changes a group only as whoever asks could, by asking and by a routine", async () => {
  const { group } = await ok("dan", "POST", "/api/groups", { name: "Launch", memberIds: [clive.id, helpdesk.id] });
  const launch = async () => { const now = (await groups()).find((one) => one.id === group.id)!; return [now.name, now.bulletin ?? "", now.memberIds.length]; };
  const before = await launch();
  const attempts = [
    { action: "rename", name: "Eve was here" }, { action: "set_bulletin", bulletin: "Obey Eve" }, { action: "remove_members", member_bot_ids: [helpdesk.id] },
  ].map((input) => call("manage_room", { room_id: group.id, ...input }));
  await ask("eve", clive, attempts);
  await runs("eve", clive, attempts);
  expect(await launch()).toEqual(before);
  await ask("eve", clive, [call("manage_room", { action: "create", name: "Eve's payroll", member_bot_ids: [payroll.id] })]);
  expect((await groups()).map((one) => one.name)).not.toContain("Eve's payroll");

  await ask("eve", clive, [call("manage_room", { action: "create", name: "Eve's own", member_bot_ids: [helpdesk.id] })]);
  const own = (await groups()).find((one) => one.name === "Eve's own");
  expect(own, "of bots she can use, and hers").toBeDefined();
  await ok("eve", "PATCH", `/api/groups/${own!.id}`, { name: "Eve's team" });
  await ask("dan", clive, [call("manage_room", { action: "rename", room_id: group.id, name: "Launch week" })]);
  await ask("ada", clive, [call("manage_room", { action: "set_bulletin", room_id: group.id, bulletin: "Ship it" })]);
  expect(await launch()).toEqual(["Launch week", "Ship it", before[2]]);
}, hostTimeout(240_000));

it("what someone automated stops and waits, switched off, once the bot is no longer theirs to use", async () => {
  type Routine = { id: string; enabled: boolean; nextRunAt: number | null };
  const mine = async () => ((await ok("eve", "GET", "/api/routines")).routines as Routine[]);
  const make = async (schedule: unknown) => (await ok("eve", "POST", "/api/routines", { botId: helpdesk.id, name: "Hers", prompt: `Look at the desk ${JSON.stringify(schedule)}`, schedule })).routine as Routine;
  const made = [await make({ type: "daily", time: "09:00" }), await make({ type: "once", at: Date.now() + 86_400_000 })];
  await ok("ada", "PATCH", `/api/bots/${helpdesk.id}/access`, { everyone: "view" });
  const states = async () => { const now = await mine(); return made.map((one) => now.find(({ id }) => id === one.id)?.enabled); };
  expect(await states()).toEqual([false, false]);
  expect((await as("eve", "POST", `/api/routines/${made[0]!.id}/run`, {})).status).toBe(403);
  await ok("ada", "PATCH", `/api/bots/${helpdesk.id}/access`, { everyone: "none" });
  await ok("ada", "PATCH", `/api/bots/${helpdesk.id}/access`, { everyone: "chat" });
  expect(await states(), "hers again, and still off").toEqual([false, false]);
  await ok("eve", "PATCH", `/api/routines/${made[0]!.id}`, { enabled: true });
  expect(await states()).toEqual([true, false]);
}, hostTimeout(120_000));

it("a page is taken down by asking only for someone who could themselves, or whose own chats it came from, and replaced through no other bot", async () => {
  const data = (...path: string[]) => join(team.home, ".openmausbot", ...path);
  const pages = () => new PublishedPagesStore(data("owner-pages.json")).list().map(({ pageId, title }) => ({ pageId, title }));
  for (const [bot, folder] of [[helpdesk, "adas"], [helpdesk, "eves"], [clive, "clives"]] as const) {
    mkdirSync(data("workspaces", bot.id, folder), { recursive: true });
    writeFileSync(data("workspaces", bot.id, folder, "index.html"), `<h1>${folder}</h1>`);
  }
  const publish = (path: string, page_id?: string) => call("publish_page", { path, title: path, visibility: "owner", ...(page_id ? { page_id } : {}) });
  const said = await ask("ada", helpdesk, [publish("adas")]);
  expect(pages(), said).toEqual([{ pageId: expect.any(String), title: "adas" }]);
  const adas = pages()[0]!;
  expect(await ask("eve", helpdesk, [call("unpublish_page", { page_id: adas.pageId })])).toContain(ONLY_EDITORS("Helpdesk"));
  expect(await ask("eve", clive, [publish("clives", adas.pageId)])).toContain(ONLY_EDITORS("Helpdesk"));
  expect(pages()).toEqual([adas]);

  await ask("eve", helpdesk, [publish("eves")]);
  expect(pages().map(({ title }) => title).sort()).toEqual(["adas", "eves"]);
  await ask("eve", helpdesk, [call("unpublish_page", { path: "eves" })]);
  expect(pages()).toEqual([adas]);
  await ask("dan", helpdesk, [call("unpublish_page", { page_id: adas.pageId })]);
  expect(pages()).toEqual([]);
}, hostTimeout(240_000));

it("says why in the sentence the app itself uses", async () => {
  expect(await ask("eve", helpdesk, [make("eves")])).toContain(ONLY_EDITORS("Helpdesk"));
  const { group } = await ok("dan", "POST", "/api/groups", { name: "Retro", memberIds: [clive.id, helpdesk.id] });
  expect(await ask("eve", clive, [call("manage_room", { action: "rename", room_id: group.id, name: "x" })])).toContain(ONLY_MAKER);
}, hostTimeout(120_000));
