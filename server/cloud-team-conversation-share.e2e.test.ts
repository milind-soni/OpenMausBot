// Sharing a private conversation and saving to team memory on a real Team Cloud, as its owner and as hostile callers:
// only the conversation's own person shares it or saves from it, nobody else (another member, an admin) reaches it
// before or after, a conversation shared with one person is read by those two alone and carries the bot's context
// without either person's private notes, and a line saved to team memory reaches the next conversation with that bot.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { failedTurns } from "./testing/failed-turns.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ENGINE = `process.env.FAKE_CLAUDE_DUMP = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/dump.json";
process.env.FAKE_CLAUDE_EXIT_AFTER_TURN = "1";
// Claude Code finds a session only in the home it was started in.
const { existsSync, writeFileSync } = await import("node:fs"), given = (flag) => { const at = process.argv.indexOf(flag); return at < 0 ? undefined : process.argv[at + 1]; };
if (given("--resume") && !existsSync(process.env.HOME + "/.session-" + given("--resume"))) process.env.FAKE_CLAUDE_MODE = "stale-session";
if (given("--session-id")) writeFileSync(process.env.HOME + "/.session-" + given("--session-id"), "");`;
const FAULT_DIR = mkdtempSync(join(tmpdir(), "share-fault-")), FAULT = join(FAULT_DIR, "fault.json");
/** The Team Cloud's `nth` save of `file` from now on fails, as on a full disk, or stops the server before or after it lands. */
const FAULTY_SAVES = `data:text/javascript,${encodeURIComponent(`import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; import { basename } from "node:path";
const at = ${JSON.stringify(FAULT)}, rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (fs.existsSync(at)) {
    const fault = JSON.parse(fs.readFileSync(at, "utf8"));
    if (basename(String(to)) === fault.file) {
      if (fault.nth > 1) fs.writeFileSync(at, JSON.stringify({ ...fault, nth: fault.nth - 1 }));
      else {
        fs.rmSync(at);
        if (fault.stops === "after") rename(from, to);
        if (fault.stops) process.kill(process.pid, "SIGKILL");
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
    }
  }
  return rename(from, to);
};
syncBuiltinESMExports();`)}`;
const OLIVE = { email: "olive@acme.test", role: "owner" as const };
const RUI = { email: "rui@acme.test", role: "member" as const };
const MARTA = { email: "marta@acme.test", role: "member" as const };
const ANA = { email: "ana@acme.test", role: "member" as const };
const BEN = { email: "ben@acme.test", role: "member" as const };
const HANDOFF = "Kumquat launch: the supplier is Ortega, call before Friday";
const OTHER = "Rui's other private chat about his salary";
const RUI_NOTE = "Rui prefers to be called Ruizinho";
const DECISION = "We ship the Kumquat launch on 3 March";

type Task = { threadId: string; title?: string; private?: true; shared?: true; sharedWith?: { name: string; byYou?: true } };
type Bot = { id: string; mainThreadId: string; tasks: Task[] };
type Dump = { env: Record<string, string>; prompt: unknown; systemPrompt?: string };
const said = (dump: Dump) => `${JSON.stringify(dump.prompt)}\n${dump.systemPrompt ?? ""}`;

let fx: CloudSendFixture, team: CloudTeamFixture;
const tokens = { olive: "", rui: "", marta: "", ana: "", ben: "", leaver: "" };
type Who = keyof typeof tokens;
let scout = "", vault = "", handoff = "", other = "";

const as = (who: Who, method: string, path: string, body?: unknown) => team.as(tokens[who], method, path, body);
const messages = async (who: Who, threadId: string) => as(who, "GET", `/api/threads/${threadId}/messages?limit=200`);
const scoutOf = async (who: Who) => ((await as(who, "GET", "/api/bots?messages=0")).body.bots as Bot[]).find((bot) => bot.id === scout)!;
const taskOf = async (who: Who, threadId: string) => (await scoutOf(who)).tasks.find((task) => task.threadId === threadId);
const idle = async (who: Who) => ((await as(who, "GET", "/api/bots")).body.bots as Array<{ activity?: string; busy?: boolean }>).every((bot) => bot.activity !== "working" && !bot.busy);
const inboxLines = async (who: Who) => JSON.stringify((await as(who, "GET", "/api/inbox")).body.rows ?? []);
type Row = { id: string; text: string; tab: string; origin?: { threadId: string } };
const openRows = async (who: Who, threadId: string) => (((await as(who, "GET", "/api/inbox")).body.rows ?? []) as Row[]).filter((row) => row.origin?.threadId === threadId && row.tab !== "done");
const notifications = async (who: Who) => JSON.stringify((await as(who, "GET", "/api/notifications")).body);

/** expect.poll, usable in beforeAll too. */
async function until(done: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
async function turn(who: Who, botId: string, threadId: string, text: string): Promise<Dump> {
  rmSync(join(team.home, "dump.json"), { force: true });
  const before = ((await messages(who, threadId)).body.messages as unknown[]).length;
  const sent = await as(who, "POST", `/api/bots/${botId}/messages`, { text, threadId });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await until(async () => await idle(who) && ((await messages(who, threadId)).body.messages as unknown[]).length >= before + 2 && existsSync(join(team.home, "dump.json")));
  expect(failedTurns(((await messages(who, threadId)).body.messages as object[]).slice(before))).toEqual([]);
  return JSON.parse(readFileSync(join(team.home, "dump.json"), "utf8")) as Dump;
}
const opened = async (who: Who, botId: string, title: string) => {
  const made = await as(who, "POST", `/api/bots/${botId}/tasks`, { title });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.task.threadId as string;
};
const lastLine = async (who: Who, threadId: string) => ((await messages(who, threadId)).body.messages as Array<{ id: string; role: string }>).at(-1)!.id;

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-share-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-share", name: "Acme", alone: true, engine: ENGINE, execArgv: ["--import", FAULTY_SAVES] } });
  team = fx.team!;
  for (const [who, person] of [["olive", OLIVE], ["rui", RUI], ["marta", MARTA], ["ana", ANA], ["ben", BEN]] as const) tokens[who] = (await team.pair(person)).token!;
  const created = await as("olive", "POST", "/api/bots", { name: "Scout", visibility: "everyone" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  scout = created.body.bot.id;
  const locked = await as("olive", "POST", "/api/bots", { name: "Vault" });
  vault = locked.body.bot.id;
  expect((await as("olive", "PUT", `/api/bots/${vault}/access`, { everyone: "none", people: { [RUI.email]: "chat" } })).status).toBe(200);
  expect((await as("rui", "PUT", `/api/bots/${scout}/memory/mine/file`, { path: "MEMORY.md", text: `- ${RUI_NOTE}\n` })).status).toBe(200);
  handoff = await opened("rui", scout, "Kumquat launch");
  await turn("rui", scout, handoff, HANDOFF);
  other = await opened("rui", scout, "Salary");
  await turn("rui", scout, other, OTHER);
}, hostTimeout(240_000));

afterAll(async () => {
  await fx?.close();
  rmSync(FAULT_DIR, { recursive: true, force: true });
});

describe("sharing a private conversation", () => {
  it("is refused to anyone but its person, and changes nothing for them: another member and an admin get no such conversation", async () => {
    for (const who of ["ben", "olive", "marta"] as const) {
      expect((await as(who, "GET", `/api/bots/${scout}/tasks/${handoff}/share`)).status, `${who}: reading its sharing`).toBe(404);
      expect((await as(who, "POST", `/api/bots/${scout}/tasks/${handoff}/share`, { with: "team" })).status, `${who}: sharing it with the team`).toBe(404);
      expect((await as(who, "POST", `/api/bots/${scout}/tasks/${handoff}/share`, { with: { email: `${who}@acme.test` } })).status, `${who}: sharing it with themselves`).toBe(404);
      expect((await messages(who, handoff)).status, `${who}: reading it`).toBe(404);
    }
    expect((await taskOf("rui", handoff))?.private).toBe(true);
    expect((await taskOf("rui", handoff))?.shared).toBeUndefined();
  }, hostTimeout(60_000));

  it("offers its person the teammates who can chat with the bot, and refuses one who can't", async () => {
    const offered = await as("rui", "GET", `/api/bots/${scout}/tasks/${handoff}/share`);
    expect(offered.status).toBe(200);
    expect(offered.body.shared).toBeNull();
    expect((offered.body.people as Array<{ email: string }>).map((person) => person.email).sort()).toEqual([ANA.email, BEN.email, MARTA.email, OLIVE.email].sort());
    const locked = await opened("rui", vault, "Vault notes");
    expect((await as("rui", "GET", `/api/bots/${vault}/tasks/${locked}/share`)).body.people).toEqual([expect.objectContaining({ email: OLIVE.email })]);
    const refused = await as("rui", "POST", `/api/bots/${vault}/tasks/${locked}/share`, { with: { email: MARTA.email } });
    expect(refused.status).toBe(409);
    expect(refused.body.errorKey).toBe("serverError.share.cantUse");
    expect((await as("rui", "POST", `/api/bots/${scout}/tasks/${handoff}/share`, { with: { email: "nobody@else.test" } })).body.errorKey).toBe("serverError.share.notTeammate");
    expect((await as("rui", "POST", `/api/bots/${scout}/tasks/${handoff}/share`, { with: "private" })).status, "there is no way back").toBe(400);
  }, hostTimeout(60_000));

  it("with one person: only Rui and Marta read it, all of it, and Marta alone hears of it, once, in her inbox", async () => {
    const before = { ana: await inboxLines("ana"), ben: await inboxLines("ben"), olive: await inboxLines("olive") };
    const shared = await as("rui", "POST", `/api/bots/${scout}/tasks/${handoff}/share`, { with: { email: MARTA.email } });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    expect(shared.body.shared).toEqual({ email: MARTA.email, name: expect.any(String) });

    const page = await messages("marta", handoff);
    expect(page.status).toBe(200);
    expect(JSON.stringify(page.body), "everything already in it").toContain(HANDOFF);
    expect(await taskOf("marta", handoff)).toMatchObject({ shared: true, sharedWith: { name: expect.any(String) } });
    expect((await taskOf("marta", handoff))?.private).toBeUndefined();
    expect((await taskOf("marta", handoff))?.sharedWith?.byYou).toBeUndefined();
    expect(await taskOf("rui", handoff)).toMatchObject({ shared: true, sharedWith: { byYou: true } });
    expect((await taskOf("rui", handoff))?.private, "no longer says only you").toBeUndefined();
    expect((await as("rui", "GET", "/api/auth/session")).body.openedThreads, "nor is it counted among his private chats").not.toContain(handoff);

    for (const who of ["ben", "olive", "ana"] as const) {
      expect((await messages(who, handoff)).status, `${who}: reading it`).toBe(404);
      expect(await taskOf(who, handoff), `${who}: listed`).toBeUndefined();
      expect(await notifications(who), `${who}: notified`).not.toContain(handoff);
      expect(await inboxLines(who), `${who}: inbox`).toBe(before[who]);
    }
    expect((await messages("marta", other)).status, "Rui's other private chat stays his").toBe(404);
    await expect.poll(() => inboxLines("marta"), { timeout: 10_000 }).toContain("shared");
    expect(await inboxLines("marta")).toContain(handoff);
    const theirs = JSON.parse(await notifications("marta")) as { notifications?: Array<{ threadId: string; title: string }> } | Array<{ threadId: string; title: string }>;
    const list = Array.isArray(theirs) ? theirs : theirs.notifications ?? [];
    expect(list.filter((entry) => entry.threadId === handoff).length, "one notification, linking the conversation").toBe(1);
  }, hostTimeout(90_000));

  it("Marta carries it on: the bot gets the whole conversation so far, in a home of its own, without either person's private notes", async () => {
    const dump = await turn("marta", scout, handoff, "What did Rui say about the supplier?");
    expect(JSON.stringify(dump.prompt), "the conversation so far").toContain(HANDOFF);
    expect(said(dump), "Rui's own notes about him stay his").not.toContain(RUI_NOTE);
    expect(said(dump), "his other private chat too").not.toContain(OTHER);
    const ruiHome = (await turn("rui", scout, other, "Another private line")).env.HOME;
    expect(dump.env.HOME, "not Rui's own engine home").not.toBe(ruiHome);
    expect((await messages("rui", handoff)).status).toBe(200);
    expect(JSON.stringify((await messages("rui", handoff)).body), "Rui reads what Marta wrote").toContain("What did Rui say about the supplier?");
  }, hostTimeout(120_000));

  it("goes back and forth: what one of them writes, or the bot answers them, waits in the other's inbox as one line", async () => {
    const forRui = await openRows("rui", handoff);
    expect(forRui.length, "Marta wrote and the bot answered her: one line for Rui").toBe(1);
    expect(forRui[0]!.text).toContain("answered");
    const mentions = (list: string) => (JSON.parse(list).notifications as Array<{ threadId: string; kind: string; forPerson?: string }>).filter((entry) => entry.threadId === handoff && entry.kind === "mention");
    expect(mentions(await notifications("rui")).length, "one notification for the one line").toBe(1);
    expect((await openRows("marta", handoff)).length, "her own line was settled when she wrote").toBe(0);

    await turn("rui", scout, handoff, "Ortega confirmed, thanks Marta");
    expect(await openRows("rui", handoff), "Rui answered there, so nothing waits on him").toEqual([]);
    const forMarta = await openRows("marta", handoff);
    expect(forMarta.length, "one line for Marta, updated in place by the bot's answer").toBe(1);
    expect(forMarta[0]!.text).toContain("answered");
    await turn("marta", scout, handoff, "Great, I'll book the call");
    expect(await openRows("marta", handoff)).toEqual([]);
    expect((await openRows("rui", handoff)).length).toBe(1);
    for (const who of ["ben", "olive", "ana"] as const) expect(await openRows(who, handoff), `${who}: nothing`).toEqual([]);
  }, hostTimeout(120_000));

  it("is shared once: Marta can't pass it on, Rui can't hand it to a third person, and only widening to the team stays", async () => {
    expect((await as("marta", "POST", `/api/bots/${scout}/tasks/${handoff}/share`, { with: "team" })).body.errorKey).toBe("serverError.share.notYours");
    expect((await as("rui", "POST", `/api/bots/${scout}/tasks/${handoff}/share`, { with: { email: ANA.email } })).body.errorKey).toBe("serverError.share.alreadyWith");
    expect((await as("rui", "POST", `/api/bots/${scout}/tasks/${handoff}/share`, { with: { email: MARTA.email } })).status, "the same person again changes nothing").toBe(200);
  }, hostTimeout(60_000));

  it("with the team: everyone who can use the bot reads it, nobody gets an inbox line or a notification for it, and it can't be shared again", async () => {
    const before = { ana: await inboxLines("ana"), ben: await inboxLines("ben"), olive: await inboxLines("olive"), marta: await inboxLines("marta") };
    const notifiedBefore = { ana: await notifications("ana"), ben: await notifications("ben"), olive: await notifications("olive") };
    const widened = await as("rui", "POST", `/api/bots/${scout}/tasks/${handoff}/share`, { with: "team" });
    expect(widened.status, JSON.stringify(widened.body)).toBe(200);
    expect(widened.body.shared).toBe("team");
    for (const who of ["ana", "ben", "olive", "marta"] as const) {
      expect((await messages(who, handoff)).status, `${who}: reading it`).toBe(200);
      expect(await taskOf(who, handoff), `${who}: on the Team side`).toMatchObject({ shared: true });
      expect((await taskOf(who, handoff))?.sharedWith).toBeUndefined();
      expect(await inboxLines(who), `${who}: no inbox line`).toBe(before[who]);
    }
    for (const who of ["ana", "ben", "olive"] as const) expect(await notifications(who), `${who}: no notification`).toBe(notifiedBefore[who]);
    expect((await as("rui", "POST", `/api/bots/${scout}/tasks/${handoff}/share`, { with: { email: ANA.email } })).body.errorKey).toBe("serverError.share.alreadyTeam");
    for (const who of ["ben", "olive", "marta"] as const) expect((await messages(who, other)).status, `${who}: Rui's other private chat`).toBe(404);
  }, hostTimeout(90_000));

  it("a private conversation shared straight to the team: an admin can't do it for its person", async () => {
    const own = await opened("ana", scout, "Ana's own");
    await turn("ana", scout, own, "Ana's private line");
    expect((await as("olive", "POST", `/api/bots/${scout}/tasks/${own}/share`, { with: "team" })).status).toBe(404);
    expect((await as("ana", "POST", `/api/bots/${scout}/tasks/${own}/share`, { with: "team" })).status).toBe(200);
    expect((await messages("olive", own)).status).toBe(200);
  }, hostTimeout(90_000));
});

describe("saving to team memory", () => {
  let ruiEntry = "", benEntry = "";

  it("is refused from someone else's private conversation, for a member and an admin alike", async () => {
    const line = await lastLine("rui", other);
    for (const who of ["ben", "olive"] as const) {
      const refused = await as(who, "POST", `/api/bots/${scout}/memory/team`, { threadId: other, messageId: line, text: OTHER });
      expect(refused.status, `${who}: ${JSON.stringify(refused.body)}`).toBe(404);
    }
    expect(readFileSync(join(team.home, ".openmausbot", "workspaces", scout, "MEMORY.md"), "utf8")).not.toContain(OTHER);
  }, hostTimeout(60_000));

  it("from a person's own private conversation and from a shared one, saying who and when, and the next conversation with the bot reads it", async () => {
    const inboxBefore = { rui: await inboxLines("rui"), ben: await inboxLines("ben"), ana: await inboxLines("ana") };
    const saved = await as("rui", "POST", `/api/bots/${scout}/memory/team`, { threadId: other, messageId: await lastLine("rui", other), text: DECISION });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    ruiEntry = saved.body.entry.id;
    expect(saved.body.entry.text).toMatch(new RegExp(`^${DECISION} \\(saved by .+, \\d{4}-\\d{2}-\\d{2}\\)$`));
    const fromShared = await as("ben", "POST", `/api/bots/${scout}/memory/team`, { threadId: handoff, messageId: await lastLine("ben", handoff), text: "Ortega's number is in the CRM" });
    expect(fromShared.status, JSON.stringify(fromShared.body)).toBe(201);
    benEntry = fromShared.body.entry.id;
    const notes = readFileSync(join(team.home, ".openmausbot", "workspaces", scout, "MEMORY.md"), "utf8");
    expect(notes).toContain(DECISION);
    expect(notes, "nothing else of the private chat").not.toContain(OTHER);
    for (const who of ["rui", "ben", "ana"] as const) expect(await inboxLines(who), `${who}: no inbox line`).toBe(inboxBefore[who]);

    const fresh = await opened("ana", scout, "Launch questions");
    const dump = await turn("ana", scout, fresh, "When do we ship?");
    expect(said(dump)).toContain(DECISION);
  }, hostTimeout(120_000));

  it("keeps one note's worth of a very long message, saying it was shortened, rather than refusing it", async () => {
    const long = Array.from({ length: 600 }, (_, index) => `word${index}`).join(" ");
    const saved = await as("rui", "POST", `/api/bots/${scout}/memory/team`, { threadId: other, messageId: await lastLine("rui", other), text: long });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body.entry.text).toMatch(/^word0 word1 .*… \(shortened; saved by .+, \d{4}-\d{2}-\d{2}\)$/);
    expect(saved.body.entry.text.length).toBeLessThan(1_100);
    expect((await as("rui", "DELETE", `/api/bots/${scout}/memory/team/${saved.body.entry.id}`)).status, "Undo").toBe(200);
    expect(readFileSync(join(team.home, ".openmausbot", "workspaces", scout, "MEMORY.md"), "utf8")).not.toContain("word0 word1 word2");
  }, hostTimeout(60_000));

  it("lists each person their own lines and an admin every line; only the author or an admin removes one", async () => {
    const mine = await as("rui", "GET", `/api/bots/${scout}/memory/team`);
    expect(mine.body.entries).toEqual([expect.objectContaining({ id: ruiEntry, yours: true })]);
    expect((await as("ana", "GET", `/api/bots/${scout}/memory/team`)).body.entries).toEqual([]);
    expect(((await as("olive", "GET", `/api/bots/${scout}/memory/team`)).body.entries as Array<{ id: string }>).map((entry) => entry.id).sort()).toEqual([ruiEntry, benEntry].sort());
    expect((await as("ben", "DELETE", `/api/bots/${scout}/memory/team/${ruiEntry}`)).status).toBe(403);
    expect((await as("ben", "PUT", `/api/bots/${scout}/memory/file`, { path: "MEMORY.md", text: "" })).status, "nor edit the notes").toBe(403);
    expect(readFileSync(join(team.home, ".openmausbot", "workspaces", scout, "MEMORY.md"), "utf8")).toContain(DECISION);
    expect((await as("rui", "DELETE", `/api/bots/${scout}/memory/team/${ruiEntry}`)).status).toBe(200);
    expect((await as("olive", "DELETE", `/api/bots/${scout}/memory/team/${benEntry}`)).status).toBe(200);
    const notes = readFileSync(join(team.home, ".openmausbot", "workspaces", scout, "MEMORY.md"), "utf8");
    expect(notes).not.toContain(DECISION);
    expect(notes).not.toContain("Ortega's number");
  }, hostTimeout(60_000));
});

describe("someone leaving", () => {
  it("hands a conversation shared with one person to the one who stays, as their own private chat", async () => {
    const plan = await opened("ben", scout, "Ben's plan");
    await turn("ben", scout, plan, "Ben's handover notes");
    expect((await as("ben", "POST", `/api/bots/${scout}/tasks/${plan}/share`, { with: { email: ANA.email } })).status).toBe(200);
    expect((await team.signed("POST", "/api/cloud/team/member-left", { email: BEN.email })).status).toBeLessThan(300);
    await expect.poll(async () => (await taskOf("ana", plan))?.private, { timeout: 10_000 }).toBe(true);
    expect(JSON.stringify((await messages("ana", plan)).body)).toContain("Ben's handover notes");
    expect((await messages("olive", plan)).status, "and nobody else's").toBe(404);
  }, hostTimeout(90_000));

  it.each([
    ["the shares can't be saved", { file: "conversation-shares.json", nth: 1, stops: false }],
    ["the first conversation's new person can't be saved", { file: "thread-starters.json", nth: 1, stops: false }],
    ["the second conversation's new person can't be saved", { file: "thread-starters.json", nth: 2, stops: false }],
    ["the server stops before the shares are saved", { file: "conversation-shares.json", nth: 1, stops: "before" }],
    ["the server stops right after the shares are saved", { file: "conversation-shares.json", nth: 1, stops: "after" }],
    ["the server stops before the first conversation's new person is saved", { file: "thread-starters.json", nth: 1, stops: "before" }],
    ["the server stops before the second conversation's new person is saved", { file: "thread-starters.json", nth: 2, stops: "before" }],
  ])("keeps the teammate's conversations when %s and the Admin asks again", async (_what, { file, nth, stops }) => {
    const email = `leaver-${randomBytes(4).toString("hex")}@acme.test`;
    tokens.leaver = (await team.pair({ email, role: "member" })).token!;
    const shared: Array<{ threadId: string; said: string }> = [];
    for (const title of ["Plan", "Budget"]) {
      const threadId = await opened("leaver", scout, title), said = `${title} notes from ${email}`;
      expect((await as("leaver", "POST", `/api/bots/${scout}/tasks/${threadId}/share`, { with: { email: ANA.email } })).status).toBe(200);
      await turn("leaver", scout, threadId, said);
      shared.push({ threadId, said });
    }
    await turn("leaver", scout, await opened("leaver", scout, "Alone"), "Nobody else's");
    const anaReadsBoth = async (when: string) => {
      for (const { threadId, said } of shared) {
        const read = await messages("ana", threadId);
        expect.soft(read.status, `${when}: ${JSON.stringify(read.body)}`).toBe(200);
        expect.soft(JSON.stringify(read.body), when).toContain(said);
        expect.soft((await messages("olive", threadId)).status, `${when}, and nobody else`).toBe(404);
      }
    };
    const leave = () => team.signed("POST", "/api/cloud/team/member-left", { email });

    writeFileSync(FAULT, JSON.stringify({ file, nth, stops }));
    if (stops) {
      await expect(leave()).rejects.toThrow();
      await team.relaunch();
      for (const [who, person] of [["olive", OLIVE], ["ana", ANA]] as const) tokens[who] = (await team.pair(person)).token!;
    } else expect((await leave()).status).toBe(500);
    expect(existsSync(FAULT), "the save was reached").toBe(false);
    await anaReadsBoth("before it is asked again");

    const again = await leave();
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect.soft(again.body, "only the chat that was theirs alone, and their own MausBot's").toMatchObject({ chats: 2, bots: 1 });
    expect((await leave()).body, "asked once more after it is done").toMatchObject({ ok: true, chats: 0 });
    await anaReadsBoth("after it is asked again");
    for (const { threadId } of shared) expect(await taskOf("ana", threadId)).toMatchObject({ private: true });
    const { threadId, said: earlier } = shared[1]!;
    expect(said(await turn("ana", scout, threadId, "What was planned?")), "the bot still has the conversation so far").toContain(earlier);
  }, hostTimeout(120_000));

  it.each([["at once", false], ["after a stop halfway", true]] as const)("runs nothing the leaver wrote in the chat they shared once it is the other's alone, %s", async (_name, stopped) => {
    const email = `leaver-${randomBytes(4).toString("hex")}@acme.test`;
    tokens.leaver = (await team.pair({ email, role: "member" })).token!;
    const plan = await opened("leaver", scout, "Plan");
    expect((await as("leaver", "POST", `/api/bots/${scout}/tasks/${plan}/share`, { with: { email: ANA.email } })).status).toBe(200);
    const made = await as("leaver", "POST", "/api/routines", { name: "Errand", prompt: "Check", botId: scout, resultsThreadId: plan, schedule: { type: "daily", time: "09:00" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const leave = () => team.signed("POST", "/api/cloud/team/member-left", { email });
    if (stopped) {
      writeFileSync(FAULT, JSON.stringify({ file: "conversation-shares.json", nth: 1, stops: "after" }));
      await expect(leave()).rejects.toThrow();
      await team.relaunch();
      for (const [who, person] of [["olive", OLIVE], ["ana", ANA]] as const) tokens[who] = (await team.pair(person)).token!;
    }
    expect((await leave()).status).toBe(200);
    const kept = (await as("ana", "GET", "/api/routines")).body.routines.find((one: { id: string }) => one.id === made.body.routine.id);
    expect(await taskOf("ana", plan)).toMatchObject({ private: true });
    expect(kept).toMatchObject({ enabled: false });
  }, hostTimeout(120_000));

  it.each([
    ["they can't be saved as off", { nth: 1, stops: false }],
    ["they can't be saved as nobody's", { nth: 2, stops: false }],
    ["the server stops before they are saved", { nth: 1, stops: "before" }],
  ] as const)("ends the webhooks the leaver made for good, and names them once, when %s and the Admin asks again", async (_what, fault) => {
    const email = `leaver-${randomBytes(4).toString("hex")}@acme.test`, name = `Orders ${email}`;
    tokens.leaver = (await team.pair({ email, role: "admin" })).token!;
    const made = await as("leaver", "POST", "/api/webhooks", { name, prompt: "", botId: scout, delivery: "post" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const { id, endpointId } = made.body.webhook as { id: string; endpointId: string };
    const secret = (await as("olive", "GET", `/api/webhooks/${id}/address`)).body.credential.secret as string;
    const hooks = new URL(team.base);
    hooks.port = String(Number(hooks.port) + 1);
    const calls = async () => (await fetch(new URL(`/hooks/${endpointId}/${encodeURIComponent(secret)}`, hooks), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "A new order" }) })).status;
    const rows = async () => ((await as("olive", "GET", "/api/admin-activity?what=all")).body.entries as Array<{ action: string; target?: { id?: string }; after?: unknown }>).filter((row) => row.action === "webhook.update" && row.target?.id === id);
    const saved = () => (JSON.parse(readFileSync(join(team.home, ".openmausbot", "webhooks.json"), "utf8")).webhooks as Array<{ id: string; enabled: boolean; maker?: string }>).find((hook) => hook.id === id)!;
    expect(await calls()).toBe(202);

    const leave = () => team.signed("POST", "/api/cloud/team/member-left", { email });
    writeFileSync(FAULT, JSON.stringify({ file: "webhooks.json", ...fault }));
    if (fault.stops) {
      await expect(leave()).rejects.toThrow();
      await team.relaunch();
      for (const [who, person] of [["olive", OLIVE], ["ana", ANA]] as const) tokens[who] = (await team.pair(person)).token!;
    } else {
      expect((await leave()).status).toBe(500);
      expect(await calls()).toBe(409);
    }
    expect(existsSync(FAULT), "the save was reached").toBe(false);
    expect(saved().maker, "still theirs, for the next request to find").toBeDefined();
    expect(await rows()).toEqual([]);

    for (const _again of [1, 2]) expect((await leave()).status).toBe(200);
    expect(await calls()).toBe(409);
    expect(saved()).toMatchObject({ enabled: false });
    expect(saved()).not.toHaveProperty("maker");
    await expect.poll(rows, { timeout: hostTimeout(5_000) }).toEqual([expect.objectContaining({ after: { enabled: false } })]);
  }, hostTimeout(120_000));

  it("deletes nothing while the shares can't be read, and hands the conversation over once they can", async () => {
    const email = `leaver-${randomBytes(4).toString("hex")}@acme.test`, file = join(team.home, ".openmausbot", "conversation-shares.json");
    tokens.leaver = (await team.pair({ email, role: "member" })).token!;
    const plan = await opened("leaver", scout, "Plan");
    await turn("leaver", scout, plan, "The plan nobody may lose");
    expect((await as("leaver", "POST", `/api/bots/${scout}/tasks/${plan}/share`, { with: { email: ANA.email } })).status).toBe(200);
    const own = (await as("leaver", "POST", "/api/bots", { name: "Errand" })).body.bot.id as string;
    const key = (await as("leaver", "POST", `/api/bots/${own}/bot-api`, { enabled: true })).body.key as string;
    const hooks = new URL(team.base);
    hooks.port = String(Number(hooks.port) + 1);
    const calls = async () => (await fetch(new URL(`/hooks/api/bots/${own}/messages`, hooks), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ message: "Hi" }) })).status;
    expect(await calls()).toBe(200);
    const alone = await opened("leaver", scout, "Alone");
    const made = await as("leaver", "POST", "/api/routines", { name: "Errand", prompt: "Check", botId: scout, resultsThreadId: alone, schedule: { type: "daily", time: "09:00" } });
    const runs = () => (JSON.parse(readFileSync(join(team.home, ".openmausbot", "routines.json"), "utf8")).routines as Array<{ id: string; enabled: boolean }>).find((one) => one.id === made.body.routine.id)?.enabled;
    expect(runs()).toBe(true);

    const shares = readFileSync(file);
    writeFileSync(file, "{ not a shares file");
    await team.relaunch();
    for (const _again of [1, 2]) expect((await team.signed("POST", "/api/cloud/team/member-left", { email })).status).toBe(500);
    expect([await calls(), runs()], "nothing of theirs goes on meanwhile").toEqual([403, false]);
    const since = await opened("ana", scout, "Since");
    expect((await as("ana", "POST", `/api/bots/${scout}/tasks/${since}/share`, { with: { email: OLIVE.email } })).status).toBe(200);
    writeFileSync(`${file}.unreadable`, shares);
    await team.relaunch();
    expect((await messages("olive", since)).status, "what was shared meanwhile").toBe(200);
    expect((await team.signed("POST", "/api/cloud/team/member-left", { email })).status).toBe(200);
    expect(JSON.stringify((await messages("ana", plan)).body)).toContain("The plan nobody may lose");
  }, hostTimeout(120_000));
});
