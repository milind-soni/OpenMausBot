// Below Full access, a question the bot that handed the work on was to decide, and left unanswered, goes to the person
// (docs/runtime-contract.md §2): end to end on a Team Cloud, where Marco's Chief Fuchs, whose chat is his inbox, hands
// work to Dachs, both on "Ask for approval". Dachs asks with its question tool, so the question goes to Fuchs first. When
// Fuchs's turn ends without an answer, or Fuchs has not answered within the wait (OMB_HANDOFF_DECIDE_WAIT_MS, shortened
// here), the card that said Fuchs decides becomes Marco's question: he is notified, it is in his inbox, Dachs never goes
// on with its own default, and the first answer is the only one. The engine is the scripted synthetic Claude CLI.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const MARCO = { email: "marco@acme.test", role: "owner" as const };
const SETTLED = "Your downstream room requests have settled.";
const ENGINE = `const dir = process.env.FAKE_CLAUDE_FIXTURE_DIR;
process.env.FAKE_CLAUDE_ROOM_PLAN = dir + "/room-plan.json";`;
const TOKEN = `ops_fake-team-${randomBytes(8).toString("hex")}`;
const WAIT_MS = 4_000;

type Card = { requestId?: string; subtitle?: string; options?: string[]; answered?: string; answeredText?: string; answeredBy?: { kind: string; name?: string } };
type Row = { id: string; role: string; kind: string; text?: string; card?: Card; tool?: { name: string }; inbox?: { kind: string } };
type Bot = { id: string; name: string; busy?: boolean; activity?: string; tasks?: Array<{ threadId: string; openedBy?: { botId: string } }> };
type Note = { kind: string; body: string };

let fx: CloudSendFixture, team: CloudTeamFixture;
let marco = "";
let fuchs: Bot, dachs: Bot;
let inbox = "";

const file = (name: string) => join(team.home, name);
const plan: Record<string, { script: unknown[] }> = {};
const script = (botId: string, ...entries: unknown[]) => {
  (plan[botId] ??= { script: [] }).script.push(...entries);
  writeFileSync(file("room-plan.json"), JSON.stringify(plan));
};
const turns = (botId: string): Array<{ planKey?: string; prompt: unknown; evidence?: unknown }> => {
  const path = file("room-plan.json.evidence.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((turn) => turn.botId === botId) : [];
};
const keys = (botId: string, job: string) => turns(botId).map((turn) => turn.planKey).filter((key) => key?.startsWith(job));
const told = (botId: string, key: string) => JSON.stringify(turns(botId).find((turn) => turn.planKey === key)?.prompt ?? "");
const messages = async (threadId: string) => ((await team.as(marco, "GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as Row[];
const bots = async () => (await team.as(marco, "GET", "/api/bots")).body.bots as Bot[];
const idle = async () => (await bots()).every((bot) => !bot.busy && bot.activity !== "working");
const notes = async () => ((await team.as(marco, "GET", "/api/notifications")).body.notifications ?? []) as Note[];
const needsYou = async () => ((await team.as(marco, "GET", "/api/needs-you")).body.items ?? []) as Array<{ kind: string; text?: string }>;
const workThread = async () => ((await bots()).find((bot) => bot.id === dachs.id)!.tasks ?? []).find((task) => task.openedBy?.botId === fuchs.id)?.threadId;
const dachsTasks = async () => ((await bots()).find((bot) => bot.id === dachs.id)!.tasks ?? []).length;

async function until(done: () => Promise<boolean> | boolean, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
async function say(bot: Bot, threadId: string, text: string) {
  const sent = await team.as(marco, "POST", `/api/bots/${bot.id}/messages`, { text, threadId });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
}
const handOn = (job: string) => ({ key: `${job}-L`, match: [`${job}-JOB`], steps: [{ arguments: { bot_ids: [dachs.id], message: `${job}-BRIEF: Prüfe den Abschlusstext.` } }], reply: `${job}-L: weitergegeben.` });
const done = (job: string) => ({ key: `${job}-L-DONE`, match: [SETTLED, `${job}-JOB`], reply: `${job}-L-DONE: fertig.` });
/** Dachs asks with its question tool, which sends the question to Fuchs, and ends its turn on it with a default. */
const asksFuchs = (job: string, question: string) => [
  { key: `${job}-B2`, match: [`${job}-BRIEF`, "answered: "], reply: `${job}-B2: erledigt.` },
  { key: `${job}-B`, match: [`${job}-BRIEF`], timeoutMs: 120_000, steps: [{ server: "ogb", tool: "ask_user", arguments: { question } }],
    reply: `Geprüft.\nNEEDS INPUT: ${question}\nDefault: Kurz` },
];
/** The question card in Dachs's work thread, once it asks Marco: no longer one Fuchs decides. */
const openForMarco = async (work: string, question: string) =>
  (await messages(work)).find((line) => line.card?.subtitle === question && line.card.requestId?.startsWith("needs-input-") && !line.card.answered && !line.card.answeredBy);
const copyInInbox = async (question: string) => (await messages(inbox)).find((line) => line.inbox?.kind === "ask" && line.card?.subtitle === question);

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: TOKEN, team: { id: "team-acme-dq", name: "Acme", engine: ENGINE, env: { OMB_HANDOFF_DECIDE_WAIT_MS: String(WAIT_MS) } } });
  team = fx.team!;
  writeFileSync(file("room-plan.json"), "{}");
  marco = (await team.pair(MARCO)).token!;
  const create = async (body: Record<string, unknown>) => {
    const created = await team.as(marco, "POST", "/api/bots", body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.bot as Bot;
  };
  fuchs = await create({ name: "Fuchs", reportsTo: MARCO.email });
  expect((await team.as(marco, "PATCH", `/api/bots/${fuchs.id}`, { chiefOfStaff: true })).status).toBe(200);
  dachs = await create({ name: "Dachs", reportsTo: MARCO.email });
  for (const bot of [fuchs, dachs]) expect((await team.as(marco, "PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask", applyToAllThreads: true })).status).toBe(200);
  const opened = await team.as(marco, "POST", `/api/bots/${fuchs.id}/tasks`, { title: "Marco und Fuchs" });
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  inbox = opened.body.task.threadId as string;
}, hostTimeout(180_000));

afterAll(async () => {
  await fx?.close();
});

describe("below Full access a question the bot that handed the work on leaves unanswered goes to the person", () => {
  it("asks Marco once Fuchs's turn with the question ends without an answer: the card Fuchs was deciding becomes his question, in his inbox, and his answer is what Dachs goes on with", async () => {
    const question = "Welche Formulierung soll der Abschlusstext bekommen?";
    script(fuchs.id, handOn("F1"), done("F1"), { key: "F1-L-ASKED", match: ["yours to answer", "F1-JOB"], reply: "F1-L-ASKED: weiß ich nicht." });
    script(dachs.id, ...asksFuchs("F1", question));
    const before = (await notes()).length;
    await say(fuchs, inbox, "F1-JOB: Lass Dachs den Abschlusstext prüfen.");
    await until(() => keys(fuchs.id, "F1").includes("F1-L-ASKED"), 90_000);
    expect(told(fuchs.id, "F1-L-ASKED")).toMatch(/If you cannot tell, send nothing: it goes to [^"]+ instead\./);
    await until(async () => (await workThread()) !== undefined && Boolean(await openForMarco((await workThread())!, question)), 60_000);
    const work = (await workThread())!;
    expect((await messages(work)).some((line) => [`Asked Fuchs, not you: ${question}`, `Fuchs gefragt, nicht dich: ${question}`].includes(line.tool?.name ?? "")), "it went to Fuchs first").toBe(true);
    expect((await openForMarco(work, question))!.card).toMatchObject({ options: ["Kurz"] });
    expect((await messages(work)).filter((line) => line.card?.subtitle === question), "one card, not two").toHaveLength(1);
    await until(async () => Boolean(await copyInInbox(question)));
    const since = (await notes()).slice(0, (await notes()).length - before);
    expect(since.filter((note) => note.kind === "question").map((note) => note.body)).toEqual([question]);
    expect((await needsYou()).filter((item) => item.kind === "question").map((item) => item.text)).toEqual([question]);
    expect(keys(dachs.id, "F1"), "Dachs did not go on with its default").toEqual(["F1-B"]);

    const answered = await team.as(marco, "POST", `/api/threads/${inbox}/respond`, { requestId: (await copyInInbox(question))!.card!.requestId, behavior: "answer", message: "Kurz und freundlich" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await until(() => keys(dachs.id, "F1").includes("F1-B2"), 90_000);
    expect(told(dachs.id, "F1-B2")).toContain('The person answered: \\"Kurz und freundlich\\"');
    expect(told(dachs.id, "F1-B2")).not.toContain("No answer was received");
    await until(async () => (await messages(inbox)).some((line) => line.text === "F1-L-DONE: fertig."), 90_000);
    expect((await needsYou()).filter((item) => item.kind === "question")).toEqual([]);
    await until(idle);
  }, hostTimeout(240_000));

  it("asks Marco once Fuchs has not answered within the wait, and refuses Fuchs's late answer after Marco's: Dachs gets one answer, and nothing new starts", async () => {
    const question = "Soll der Abschlusstext das Datum nennen?";
    script(fuchs.id, handOn("F2"), done("F2"),
      { key: "F2-L-ASKED", match: ["yours to answer", "F2-JOB"], timeoutMs: 120_000,
        steps: [{ delayMs: 6 * WAIT_MS, arguments: { bot_ids: [dachs.id], message: "Ohne Datum." } }], reply: "F2-L-ASKED: zu spät." });
    script(dachs.id, ...asksFuchs("F2", question));
    await say(fuchs, inbox, "F2-JOB: Lass Dachs den Abschlusstext prüfen.");
    await until(() => keys(fuchs.id, "F2").includes("F2-L"), 90_000);
    await until(async () => (await workThread()) !== undefined && Boolean(await openForMarco((await workThread())!, question)), 60_000);
    expect(keys(fuchs.id, "F2"), "Fuchs's turn with the question is still running").not.toContain("F2-L-ASKED");
    const tasksBefore = await dachsTasks();
    await until(async () => Boolean(await copyInInbox(question)));
    const answered = await team.as(marco, "POST", `/api/threads/${inbox}/respond`, { requestId: (await copyInInbox(question))!.card!.requestId, behavior: "answer", message: "Ja, mit Datum" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await until(() => keys(fuchs.id, "F2").includes("F2-L-ASKED"), 120_000);
    const late = JSON.stringify(turns(fuchs.id).find((turn) => turn.planKey === "F2-L-ASKED")?.evidence ?? "");
    expect(late).toContain("question went to the person because it was not answered in time, and it was answered there; nothing was sent");
    await until(async () => (await messages(inbox)).some((line) => line.text === "F2-L-DONE: fertig."), 90_000);
    expect(keys(dachs.id, "F2"), "one answer reached Dachs").toEqual(["F2-B", "F2-B2"]);
    expect(told(dachs.id, "F2-B2")).toContain('The person answered: \\"Ja, mit Datum\\"');
    expect(turns(dachs.id).some((turn) => JSON.stringify(turn.prompt).includes("Ohne Datum")), "Fuchs's late answer reached Dachs nowhere").toBe(false);
    expect(await dachsTasks(), "the late answer opened no new work").toBe(tasksBefore);
    await until(idle);
  }, hostTimeout(240_000));

  it("takes Fuchs's late answer while Marco has not answered yet: the first answer wins, and Marco's card shows it was answered", async () => {
    const question = "Soll der Abschlusstext die Uhrzeit nennen?";
    script(fuchs.id, handOn("F3"), done("F3"),
      { key: "F3-L-ASKED", match: ["yours to answer", "F3-JOB"], timeoutMs: 120_000,
        steps: [{ delayMs: 3 * WAIT_MS, arguments: { bot_ids: [dachs.id], message: "Ohne Uhrzeit." } }], reply: "F3-L-ASKED: beantwortet." });
    script(dachs.id, ...asksFuchs("F3", question));
    await say(fuchs, inbox, "F3-JOB: Lass Dachs den Abschlusstext prüfen.");
    await until(async () => (await workThread()) !== undefined && Boolean(await openForMarco((await workThread())!, question)), 90_000);
    await until(() => keys(dachs.id, "F3").includes("F3-B2"), 120_000);
    expect(told(dachs.id, "F3-B2")).toContain('@Fuchs answered: \\"Ohne Uhrzeit.\\"');
    const work = (await workThread())!;
    expect((await messages(work)).find((line) => line.card?.subtitle === question)!.card).toMatchObject({ answered: "answer", answeredText: "Ohne Uhrzeit.", answeredBy: { kind: "bot", name: "Fuchs" } });
    await until(async () => (await copyInInbox(question))?.card?.answered === "answer");
    const second = await team.as(marco, "POST", `/api/threads/${inbox}/respond`, { requestId: (await copyInInbox(question))!.card!.requestId, behavior: "answer", message: "Mit Uhrzeit" });
    expect(second.status, "a second answer is refused").not.toBe(200);
    await until(async () => (await messages(inbox)).some((line) => line.text === "F3-L-DONE: fertig."), 90_000);
    expect(keys(dachs.id, "F3")).toEqual(["F3-B", "F3-B2"]);
    await until(idle);
  }, hostTimeout(240_000));
});
