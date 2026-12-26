// Paged conversation lists on a Team Cloud: every list is cut from what that person's own snapshot shows, the list
// routes are an owner's or an admin's only, a member fetches by id only what they can read, and a delete is told only to
// those who could read the conversation.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const ADA = { email: "ada@acme.test", role: "member" as const };
const CLEO = { email: "cleo@acme.test", role: "member" as const };
const BEN = { email: "ben@acme.test", role: "admin" as const };
const OWNER = { email: "olive@acme.test", role: "owner" as const };
let fx: CloudSendFixture, team: CloudTeamFixture;
const tokens: Record<"owner" | "ada" | "cleo" | "ben", string> = { owner: "", ada: "", cleo: "", ben: "" };
const PEOPLE = ["owner", "ada", "cleo", "ben"] as const;
let scout: any;
let adaPrivate = "";
let ownerPrivate = "";

const get = (who: keyof typeof tokens, path: string) => team.as(tokens[who], "GET", path);
const scoutOf = async (who: keyof typeof tokens, extra = "") => ((await get(who, `/api/bots?messages=0${extra}`)).body.bots as any[]).find((bot) => bot.id === scout.id);
const idsOf = (tasks: any[]) => tasks.map((task) => task.threadId as string);
const listen = (who: keyof typeof tokens, query = "") => openSse(`${team.base}/api/events${query}`, { ...fx.edge, authorization: `Bearer ${tokens[who]}` });

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-pages", name: "Acme", env: { OMB_BOT_BOX: "0" } } });
  team = fx.team!;
  tokens.owner = (await team.pair(OWNER)).token!;
  tokens.ada = (await team.pair(ADA)).token!;
  tokens.cleo = (await team.pair(CLEO)).token!;
  tokens.ben = (await team.pair(BEN)).token!;
  const created = await team.as(tokens.owner, "POST", "/api/bots", { name: "Scout", visibility: "everyone", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  scout = created.body.bot;
  const opened = await team.as(tokens.ada, "POST", `/api/bots/${scout.id}/tasks`, { title: "Ada secret payroll" });
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  adaPrivate = opened.body.task.threadId;
  const own = await team.as(tokens.owner, "POST", `/api/bots/${scout.id}/tasks`, { title: "Owner budget notes" });
  expect(own.status, JSON.stringify(own.body)).toBe(201);
  ownerPrivate = own.body.task.threadId;
}, hostTimeout(120_000));

afterAll(async () => { await fx?.close(); });

it("the lists, the search and the unread total are an owner's or an admin's only; a member fetches by id what they can read", async () => {
  for (const who of ["ada", "cleo"] as const) {
    for (const path of [`/threads?state=open`, `/threads?q=payroll`, `/threads/unread`]) {
      expect((await get(who, `/api/bots/${scout.id}${path}`)).status, `${who} ${path}`).toBe(403);
    }
  }
  expect((await get("ada", `/api/bots/${scout.id}/threads/${adaPrivate}`)).body.thread).toEqual((await scoutOf("ada")).tasks.find((task: any) => task.threadId === adaPrivate));
  expect(await get("cleo", `/api/bots/${scout.id}/threads/${adaPrivate}`)).toMatchObject({ status: 404, body: { error: "no such thread" } });
  expect((await get("ada", `/api/bots/${scout.id}/threads/${ownerPrivate}`)).status).toBe(404);
  for (const who of ["owner", "ben"] as const) expect((await get(who, `/api/bots/${scout.id}/threads?state=open`)).status, who).toBe(200);
}, hostTimeout(60_000));

it("another person's private conversation is in no list, search, count or fetch, for the owner and an admin too", async () => {
  for (const who of ["owner", "ben"] as const) {
    const answers = await Promise.all([`/threads?state=open&limit=200`, `/threads?state=settled&limit=200`, `/threads?state=archived&limit=200`, `/threads?q=payroll`, `/threads/unread`]
      .map((path) => get(who, `/api/bots/${scout.id}${path}`)));
    for (const answer of answers) {
      expect(answer.status).toBe(200);
      expect(JSON.stringify(answer.body), who).not.toContain(adaPrivate);
      expect(JSON.stringify(answer.body), who).not.toContain("payroll");
    }
    expect((await get(who, `/api/bots/${scout.id}/threads?q=payroll`)).body.total).toBe(0);
    expect((await get(who, `/api/bots/${scout.id}/threads/${adaPrivate}`)).status, who).toBe(404);
  }
  expect((await get("ben", `/api/bots/${scout.id}/threads/${ownerPrivate}`)).status, "an admin cannot fetch the owner's").toBe(404);
  expect((await get("owner", `/api/bots/${scout.id}/threads/${ownerPrivate}`)).body.thread?.title).toBe("Owner budget notes");
}, hostTimeout(60_000));

it("the answer to filing a bot in a department shows each person their own conversations: an admin, and a Lead who is a member", async () => {
  const notes = (await team.as(tokens.owner, "POST", "/api/bots", { name: "Notes", visibility: "everyone" })).body.bot;
  expect((await team.as(tokens.owner, "PATCH", `/api/bots/${notes.id}`, { access: { everyone: "chat", people: { [ADA.email]: "edit" } } })).status).toBe(200);
  const own = {} as Record<"owner" | "ada" | "ben", string>;
  for (const who of ["owner", "ada", "ben"] as const) own[who] = (await team.as(tokens[who], "POST", `/api/bots/${notes.id}/tasks`, { title: `Only ${who}` })).body.task.threadId;
  const listedBy = async (who: keyof typeof own) => idsOf(((await get(who, "/api/bots?messages=0")).body.bots as any[]).find((bot) => bot.id === notes.id).tasks);
  const check = async (who: keyof typeof own, method: string, path: string, body: unknown) => {
    const answer = await team.as(tokens[who], method, path, body);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(idsOf(answer.body.bots[0].tasks), who).toEqual(await listedBy(who));
    expect(idsOf(answer.body.bots[0].tasks), who).toContain(own[who]);
    for (const other of Object.keys(own) as (keyof typeof own)[]) if (other !== who) expect(JSON.stringify(answer.body), `${who} is not shown ${other}'s`).not.toContain(own[other]);
  };
  await check("ben", "POST", "/api/sidebar-sections", { name: "Ops", botIds: [notes.id] });
  const led = await team.as(tokens.owner, "PUT", "/api/sidebar-sections/members?section=Ops", { people: [{ name: "Ada", email: ADA.email, lead: true }] });
  expect(led.status, JSON.stringify(led.body)).toBe(200);
  await check("ada", "PUT", "/api/sidebar-sections/bots?section=Ops", { addBotIds: [], removeBotIds: [notes.id] });
}, hostTimeout(60_000));

it("the snapshot's first page is each person's own conversations, a member's too", async () => {
  for (const who of PEOPLE) {
    const whole = await scoutOf(who);
    const page = await scoutOf(who, "&threads=page");
    expect(idsOf(page.tasks).sort(), who).toEqual(idsOf(whole.tasks).sort());
    expect(page.threadCounts, who).toEqual({ open: whole.tasks.filter((task: any) => !task.routineRunId).length, settled: 0, archived: 0, runs: 0, settledMore: 0 });
    expect(idsOf(page.tasks).includes(adaPrivate), who).toBe(who === "ada");
    expect(idsOf(page.tasks).includes(ownerPrivate), who).toBe(who === "owner");
    expect(JSON.stringify(page).includes("payroll"), who).toBe(who === "ada");
    expect(whole).not.toHaveProperty("threadCounts");
  }
}, hostTimeout(60_000));

it("the lists, the unread total and a fetch by id say what that person's snapshot says, the Shared chat included", async () => {
  // The admin's selected conversation is the Shared chat: the mark is theirs alone, kept per person.
  expect((await team.as(tokens.ben, "PATCH", `/api/bots/${scout.id}`, { unread: true })).status).toBe(200);
  for (const who of ["owner", "ben"] as const) {
    const whole = await scoutOf(who);
    const shared = whole.mainThreadId as string;
    const lists = await Promise.all(["open", "settled", "archived"].map((state) => get(who, `/api/bots/${scout.id}/threads?state=${state}&limit=200`)));
    const listed = lists.flatMap((list) => list.body.threads as any[]);
    // Every conversation of the snapshot, once, each exactly as the snapshot carries it.
    expect(idsOf(listed).sort(), who).toEqual(idsOf(whole.tasks.filter((task: any) => !task.routineRunId)).sort());
    for (const task of listed) expect(task, who).toEqual(whole.tasks.find((candidate: any) => candidate.threadId === task.threadId));
    const sharedTask = whole.tasks.find((task: any) => task.threadId === shared);
    expect(sharedTask).toMatchObject({ sharedChat: true, title: "Shared chat" });
    expect(listed.find((task) => task.threadId === shared), who).toMatchObject({ sharedChat: true, title: "Shared chat" });
    expect((await get(who, `/api/bots/${scout.id}/threads/${shared}`)).body.thread, who).toEqual(sharedTask);
    expect(idsOf((await get(who, `/api/bots/${scout.id}/threads?q=${encodeURIComponent("shared chat")}`)).body.threads), who).toEqual([shared]);
    const unread = (await get(who, `/api/bots/${scout.id}/threads/unread`)).body;
    const snapshotUnread = idsOf(whole.tasks.filter((task: any) => task.unread && !task.routineRunId && task.archivedAt === undefined));
    expect(unread.threadIds.sort(), who).toEqual(snapshotUnread.sort());
    expect(unread.total, who).toBe(snapshotUnread.length);
    expect(whole.unread, who).toBe(snapshotUnread.length > 0);
    expect(unread.threadIds.includes(shared), `${who}: only the admin marked the Shared chat unread`).toBe(who === "ben");
  }
}, hostTimeout(60_000));

it("finished automation runs: each person's list leaves out only theirs, and only who could see one can fetch it", async () => {
  const LATER = { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 };
  const streams: Record<string, SseRecorder> = {};
  for (const who of PEOPLE) streams[who] = await listen(who, "?frames=thread&runs=active");
  const automation = async (name: string, more: Record<string, unknown>): Promise<string> => {
    const made = await team.as(tokens.ada, "POST", "/api/routines", { name, prompt: "Look at the list", botId: scout.id, schedule: LATER, ...more });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.routine.id;
  };
  const run = async (routineId: string): Promise<string> => {
    const ran = await team.as(tokens.ada, "POST", `/api/routines/${routineId}/run`);
    expect(ran.status, JSON.stringify(ran.body)).toBe(201);
    let threadId = "";
    await vi.waitFor(async () => {
      const now = ((await get("ada", "/api/routines")).body.runs as any[]).find((candidate) => candidate.id === ran.body.run.id);
      expect(["completed", "failed"]).toContain(now?.status);
      threadId = now.threadId;
      expect((await scoutOf("ada")).tasks.find((task: any) => task.threadId === threadId)?.busy).toBe(false);
    }, { timeout: hostTimeout(60_000), interval: 100 });
    return threadId;
  };
  try {
    await Promise.all(Object.values(streams).map((stream) => stream.until((frame) => frame.kind === "hello")));
    const [shared, mine] = [await run(await automation("Standup look", { resultsThreadId: null, sameConversation: false })), await run(await automation("Quiet look", { resultsThreadId: "just-me", sameConversation: false }))];
    // Everyone's own selected conversation, so nobody's list keeps a run for being that.
    expect((await team.as(tokens.owner, "POST", `/api/bots/${scout.id}/tasks/${(await scoutOf("owner")).mainThreadId}`)).status).toBe(200);
    const reads: Record<string, string[]> = { owner: [shared], ada: [shared, mine], cleo: [shared], ben: [shared] };
    for (const who of PEOPLE) {
      const whole = await scoutOf(who), cut = await scoutOf(who, "&runs=active");
      const runs = idsOf(whole.tasks.filter((task: any) => task.routineRunId));
      expect(runs.sort(), who).toEqual([...reads[who]!].sort());
      // Whose selected conversation is private to another person gets a team one they read in its place, and it is sent.
      expect(idsOf(cut.tasks), who).toEqual(idsOf(whole.tasks).filter((id) => !runs.includes(id) || id === whole.threadId));
      expect([cut.threadId, cut.mainThreadId], who).toEqual([whole.threadId, whole.mainThreadId]);
      expect(cut.threadCounts.runs, `${who} is told only of runs they can see`).toBe(runs.length);
      for (const id of [shared, mine]) {
        const one = await get(who, `/api/bots/${scout.id}/threads/${id}`);
        if (runs.includes(id)) expect(one.body.thread, who).toEqual(whole.tasks.find((task: any) => task.threadId === id));
        else expect(one, who).toMatchObject({ status: 404, body: { error: "no such thread" } });
      }
    }
    // The last whole frame each stream got, and the last word on the runs each saw work: finished.
    expect((await team.as(tokens.owner, "PATCH", `/api/bots/${scout.id}`, { description: "Looks at the list" })).status).toBe(200);
    // A conversation that goes is a change everyone is sent as a whole bot.
    const scratch = await team.as(tokens.owner, "POST", `/api/bots/${scout.id}/tasks`, { title: "Scratch" });
    expect((await team.as(tokens.owner, "DELETE", `/api/bots/${scout.id}/tasks/${scratch.body.task.threadId}`)).status).toBe(200);
    for (const who of PEOPLE) {
      const frame = await streams[who]!.until((candidate) => candidate.kind === "bot" && candidate.bot?.id === scout.id && !candidate.tasksPartial && candidate.bot.description === "Looks at the list");
      expect(frame.bot.threadCounts?.runs, who).toBe(reads[who]!.length);
      expect(idsOf(frame.bot.tasks).filter((id) => (id === shared || id === mine) && id !== frame.bot.threadId), who).toEqual([]);
      for (const id of reads[who]!) {
        // Its last word is a frame that has it, or a whole list that leaves it out: the app takes both as finished.
        const told = streams[who]!.frames.filter((candidate) => candidate.kind === "bot" && candidate.bot?.id === scout.id)
          .flatMap((candidate) => { const task = (candidate.bot.tasks as any[]).find((one) => one.threadId === id); return task || !candidate.tasksPartial ? [task?.busy === true] : []; });
        expect(told.includes(true), `${who} saw it work`).toBe(true);
        expect(told.at(-1), `${who} heard it finish`).toBe(false);
      }
      expect(JSON.stringify(streams[who]!.frames).includes(mine), who).toBe(who === "ada");
    }
    // Unread is each person's own: Ben read the automation's one conversation before its next run answered in it.
    const daily = await automation("Daily look", { resultsThreadId: null, sameConversation: true });
    const ongoing = await run(daily);
    expect((await team.as(tokens.ben, "POST", `/api/bots/${scout.id}/read`, { threadId: ongoing })).status).toBe(200);
    expect(idsOf((await scoutOf("ben", "&runs=active")).tasks)).not.toContain(ongoing);
    expect(await run(daily)).toBe(ongoing);
    for (const who of PEOPLE) {
      expect((await scoutOf(who)).tasks.find((task: any) => task.threadId === ongoing), who).toMatchObject({ routineRunId: expect.any(String), unread: who === "ben" });
      expect(idsOf((await scoutOf(who, "&runs=active")).tasks).includes(ongoing), who).toBe(who === "ben");
    }
    // A delete is told to whoever could read the run, on this stream too.
    expect((await team.as(tokens.ada, "DELETE", `/api/bots/${scout.id}/tasks/${mine}`)).status).toBe(200);
    expect((await team.as(tokens.owner, "PATCH", `/api/bots/${scout.id}`, { description: "Done" })).status).toBe(200);
    for (const who of PEOPLE) {
      await streams[who]!.until((candidate) => candidate.kind === "bot" && candidate.bot?.id === scout.id && candidate.bot.description === "Done");
      expect(streams[who]!.frames.filter((candidate) => candidate.kind === "thread.deleted").flatMap((candidate) => candidate.threadIds).filter((id) => id !== scratch.body.task.threadId), who).toEqual(who === "ada" ? [mine] : []);
    }
    expect((await get("ada", `/api/bots/${scout.id}/threads/${mine}`)).status).toBe(410);
    expect((await get("cleo", `/api/bots/${scout.id}/threads/${mine}`)).status).toBe(404);
  } finally {
    for (const stream of Object.values(streams)) stream.close();
  }
}, hostTimeout(180_000));

it("a delete is told only to the streams that page and could read the conversation, and only they can learn it was deleted", async () => {
  const streams: Record<string, SseRecorder> = {};
  for (const who of PEOPLE) streams[who] = await listen(who, "?threads=page");
  streams.adaPlain = await listen("ada");
  try {
    await Promise.all(Object.values(streams).map((stream) => stream.until((frame) => frame.kind === "hello")));
    expect((await team.as(tokens.ada, "DELETE", `/api/bots/${scout.id}/tasks/${adaPrivate}`)).status).toBe(200);
    expect((await team.as(tokens.owner, "DELETE", `/api/bots/${scout.id}/tasks/${ownerPrivate}`)).status).toBe(200);
    // A later frame everyone receives: all that the deletes sent has arrived before it.
    expect((await team.as(tokens.owner, "PATCH", `/api/bots/${scout.id}`, { name: "Scout Two" })).status).toBe(200);
    await Promise.all(Object.values(streams).map((stream) => stream.until((frame) => frame.kind === "bot" && frame.bot?.id === scout.id && frame.bot.name === "Scout Two")));
    const deleted = (who: string) => streams[who]!.frames.filter((frame) => frame.kind === "thread.deleted").flatMap((frame) => frame.threadIds as string[]);
    expect(deleted("ada")).toEqual([adaPrivate]);
    expect(deleted("owner")).toEqual([ownerPrivate]);
    expect(deleted("cleo")).toEqual([]);
    expect(deleted("ben")).toEqual([]);
    expect(deleted("adaPlain"), "a stream that did not ask is sent no such frame").toEqual([]);
    for (const who of ["cleo", "ben", "adaPlain"]) {
      const text = JSON.stringify(streams[who]!.frames);
      expect(text.includes(adaPrivate) || text.includes(ownerPrivate), who).toBe(false);
    }
  } finally {
    for (const stream of Object.values(streams)) stream.close();
  }
  expect(await get("owner", `/api/bots/${scout.id}/threads/${ownerPrivate}`)).toMatchObject({ status: 410, body: { status: "deleted", threadId: ownerPrivate } });
  expect((await get("ben", `/api/bots/${scout.id}/threads/${ownerPrivate}`)).status, "an admin who could not read it is not told").toBe(404);
  expect((await get("owner", `/api/bots/${scout.id}/threads/${adaPrivate}`)).status, "nor the owner, of a member's").toBe(404);
  expect((await get("ben", `/api/bots/${scout.id}/threads/${adaPrivate}`)).status).toBe(404);
}, hostTimeout(90_000));
