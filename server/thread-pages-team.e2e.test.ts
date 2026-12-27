// Paged conversation lists on a Team Cloud: every list is cut from what that person's own snapshot shows, the list
// routes are an owner's or an admin's only, a member fetches by id only what they can read, and a delete is told only to
// those who could read the conversation.
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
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
const botOf = async (who: keyof typeof tokens, botId: string, extra = "") => ((await get(who, `/api/bots?messages=0${extra}`)).body.bots as any[]).find((bot) => bot.id === botId);
const scoutOf = (who: keyof typeof tokens, extra = "") => botOf(who, scout.id, extra);
const idsOf = (tasks: any[]) => tasks.map((task) => task.threadId as string);
const listen = (who: keyof typeof tokens, query = "") => openSse(`${team.base}/api/events${query}`, { ...fx.edge, authorization: `Bearer ${tokens[who]}` });

/** The desktop app's own code, loaded at run time: the server suite cannot type-import it (separate tsconfig). */
const ROOT = new URL("..", import.meta.url), app = (path: string) => import(pathToFileURL(fileURLToPath(new URL(path, ROOT))).href);

/** An automation of Ada's, and one run of it: the conversation it ran in, once it is over. */
const automation = async (name: string, more: Record<string, unknown>, botId: string = scout.id): Promise<string> => {
  const made = await team.as(tokens.ada, "POST", "/api/routines", { name, prompt: "Look at the list", botId, schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 }, ...more });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.routine.id;
};
const run = async (routineId: string, botId: string = scout.id): Promise<string> => {
  const ran = await team.as(tokens.ada, "POST", `/api/routines/${routineId}/run`);
  expect(ran.status, JSON.stringify(ran.body)).toBe(201);
  let threadId = "";
  await vi.waitFor(async () => {
    const now = ((await get("ada", "/api/routines")).body.runs as any[]).find((candidate) => candidate.id === ran.body.run.id);
    expect(["completed", "failed"]).toContain(now?.status);
    threadId = now.threadId;
    expect((await botOf("ada", botId)).tasks.find((task: any) => task.threadId === threadId)?.busy).toBe(false);
  }, { timeout: hostTimeout(60_000), interval: 100 });
  return threadId;
};

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-pages", name: "Acme", alone: true, env: { OMB_BOT_BOX: "0" } } });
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
  const streams: Record<string, SseRecorder> = {};
  for (const who of PEOPLE) streams[who] = await listen(who, "?frames=thread&changes=any&runs=active");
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

it("the app's first list asks for both, no finished runs and each bot on the person's own chat: everyone gets theirs, and is told only of runs they can read", async () => {
  const { reducer, initialState } = await app("src/state/store.tsx");
  const question = (await app("src/state/first-snapshot.ts")).chatSnapshotPath([]) as string;
  for (const part of ["runs=active", "own=1"]) expect(question).toContain(part);

  const ledger = (await team.as(tokens.owner, "POST", "/api/bots", { name: "Ledger", visibility: "everyone", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot.id as string;
  const own: Partial<Record<(typeof PEOPLE)[number], string>> = {};
  for (const who of ["owner", "ada", "ben"] as const) own[who] = (await team.as(tokens[who], "POST", `/api/bots/${ledger}/tasks`, { title: `Only ${who}` })).body.task.threadId;
  const shared = await run(await automation("Ledger standup", { resultsThreadId: null, sameConversation: false }, ledger), ledger);
  const mine = await run(await automation("Ledger salaries", { resultsThreadId: "just-me", sameConversation: false }, ledger), ledger);
  // The server has the finished run open. Only Cleo is shown it: everyone else has a chat of their own to open on.
  expect((await team.as(tokens.owner, "POST", `/api/bots/${ledger}/tasks/${shared}`)).status).toBe(200);
  const reads = { owner: [shared], ada: [shared, mine], cleo: [shared], ben: [shared] };
  const people = { owner: OWNER, ada: ADA, cleo: CLEO, ben: BEN };
  const ask = async (who: (typeof PEOPLE)[number]) => {
    const { body } = await get(who, question);
    return { body, bot: (body.bots as any[]).find((bot) => bot.id === ledger) };
  };
  const nothingOfOthers = (who: (typeof PEOPLE)[number], sent: unknown) => {
    const text = JSON.stringify(sent);
    for (const other of PEOPLE) if (other !== who && own[other]) expect(text.includes(own[other]!), `${who} is sent nothing of ${other}'s chat`).toBe(false);
    if (who !== "ada") for (const word of [mine, "salaries"]) expect(text.includes(word), `${who} is sent nothing of Ada's private run`).toBe(false);
  };
  const streams: Record<string, SseRecorder> = {};
  for (const who of PEOPLE) streams[who] = await listen(who, "?frames=thread&changes=any&runs=active");
  try {
    await Promise.all(Object.values(streams).map((stream) => stream.until((frame) => frame.kind === "hello")));
    const pages: Record<string, any> = {};
    for (const who of PEOPLE) {
      const whole = await botOf(who, ledger), { body, bot } = await ask(who);
      const runs = idsOf(whole.tasks.filter((task: any) => task.routineRunId));
      expect(runs.sort(), who).toEqual([...reads[who]].sort());
      expect(whole.threadId, `${who}: without the question, the server's own`).toBe(shared);
      expect(bot.threadId, who).toBe(own[who] ?? shared);
      expect(idsOf(bot.tasks), who).toEqual(idsOf(whole.tasks).filter((id) => !runs.includes(id) || id === bot.threadId));
      expect(bot.threadCounts?.runs, `${who} is told only of runs they can read, and of none where none is left out`).toBe(who === "cleo" ? undefined : runs.length);
      expect(bot.messages.map((message: any) => message.id), who).toEqual((await get(who, `/api/threads/${bot.threadId}/messages?limit=20`)).body.messages.map((message: any) => message.id));
      expect((body.bots as any[]).find((one) => one.id === body.home)?.defaultBot?.person, `${who} starts on their own MausBot`).toBe(people[who].email);
      nothingOfOthers(who, body);
      for (const id of [shared, mine]) {
        const one = await get(who, `/api/bots/${ledger}/threads/${id}`);
        if (runs.includes(id)) expect(one.body.thread, who).toEqual(whole.tasks.find((task: any) => task.threadId === id));
        else expect(one, who).toMatchObject({ status: 404, body: { error: "no such thread" } });
      }
      expect((await ask(who)).bot, `${who}: the same after a reload`).toEqual(bot);
      pages[who] = reducer(initialState, { type: "hydrate", bots: body.bots, groups: body.groups, sections: body.sections, computerControl: body.computerControl, home: body.home });
      expect(pages[who].selectedId, who).toBe(body.home);
    }

    // Whole frames name the server's own conversation, at first still the run: each page stays where it is.
    const from = Object.fromEntries(PEOPLE.map((who) => [who, streams[who]!.frames.length]));
    expect((await team.as(tokens.owner, "PATCH", `/api/bots/${ledger}`, { description: "Keeps the books" })).status).toBe(200);
    const scratch = await team.as(tokens.owner, "POST", `/api/bots/${ledger}/tasks`, { title: "Scratch", select: false });
    expect((await team.as(tokens.owner, "DELETE", `/api/bots/${ledger}/tasks/${scratch.body.task.threadId}`)).status).toBe(200);
    for (const who of PEOPLE) {
      const ofLedger = (frame: any) => frame.kind === "bot" && frame.bot?.id === ledger && !frame.tasksPartial && Array.isArray(frame.bot.tasks);
      await streams[who]!.until((frame) => ofLedger(frame) && frame.bot.description === "Keeps the books" && frame.bot.threadId !== shared);
      const told = streams[who]!.frames.slice(from[who]).filter(ofLedger).map((frame) => frame.bot);
      expect(told.map((bot) => bot.threadId === shared).filter((is, i, all) => is !== all[i - 1]), `${who}: a deletion moves the server off a run`).toEqual([true, false]);
      for (const bot of told) {
        const runs = idsOf(bot.tasks).filter((id) => reads.ada.includes(id));
        expect(runs, who).toEqual(bot.threadId === shared ? [shared] : []);
        expect(bot.threadCounts?.runs, who).toBe(runs.length === reads[who].length ? undefined : reads[who].length);
        pages[who] = reducer(pages[who], { type: "botPatched", bot });
        const page = pages[who].bots.find((candidate: any) => candidate.id === ledger);
        expect([page.threadId, page.threadCounts?.runs], who).toEqual([own[who] ?? shared, bot.threadCounts?.runs]);
      }
      nothingOfOthers(who, streams[who]!.frames);
    }

    // The team's earlier layout: every bot on the server's own conversation, the finished runs left out all the same.
    expect((await team.as(tokens.owner, "PATCH", "/api/config", { features: { teamLayout: false } })).status).toBe(200);
    for (const who of PEOPLE) {
      const { body, bot } = await ask(who);
      expect(body.home, who).toBeUndefined();
      expect([bot.threadId, bot.threadCounts?.runs], who).toEqual([(await botOf(who, ledger)).threadId, reads[who].length]);
      expect(idsOf(bot.tasks).filter((id) => id === shared || id === mine), who).toEqual([]);
      nothingOfOthers(who, body);
    }
  } finally {
    for (const stream of Object.values(streams)) stream.close();
    await team.as(tokens.owner, "PATCH", "/api/config", { features: { teamLayout: true } });
  }
}, hostTimeout(180_000));

it("a conversation somebody may no longer read leaves their app, and nothing of it reaches them after, live or replayed; every app shows its person's own list", async () => {
  type Person = (typeof PEOPLE)[number];
  const { reducer, initialState } = await app("src/state/store.tsx");
  const question = (await app("src/state/first-snapshot.ts")).chatSnapshotPath([]) as string;
  const { liveEventsUrl } = await app("src/lib/live-events.ts");
  const shown = (state: any, frame: any) => frame.kind === "bot" ? reducer(state, { type: "botPatched", bot: frame.bot, ...(frame.tasksPartial ? { tasksPartial: true } : {}) })
    : frame.kind === "bot.deleted" ? reducer(state, { type: "deleteBot", botId: frame.botId })
    : frame.kind === "thread.deleted" ? reducer(state, { type: "threadsDeleted", botId: frame.botId, threadIds: frame.threadIds }) : state;

  /** One person's app: its first list, its live events, and all it was ever sent. */
  const opened = async (who: Person, state: any = initialState, since = "") => {
    const page = { state, cursor: since, sent: [] as any[], stream: undefined as unknown as SseRecorder, read: 0, loads: 0 };
    const load = async () => {
      const { body } = await get(who, question);
      page.loads++;
      page.sent.push(body);
      page.state = reducer(page.state, { type: "hydrate", bots: body.bots, groups: body.groups, sections: body.sections, computerControl: body.computerControl, home: body.home });
      return body.cursor as string;
    };
    const connect = async () => {
      page.stream = await listen(who, (liveEventsUrl({ since: page.cursor, screens: false }) as string).slice("/api/events".length));
      page.read = 0;
      const hello = await page.stream.until((frame) => frame.kind === "hello");
      if (!hello.resumed) await load();
      page.cursor = hello.resumed ? page.cursor : hello.cursor;
    };
    if (!page.cursor) page.cursor = await load();
    await connect();
    const bot = (id: string) => (page.state.bots as any[]).find((one) => one.id === id);
    /** Takes in what has arrived. A stream the server ended is opened again from where it was, as the app does. */
    const takeIn = async () => {
      for (const frame of page.stream.frames.slice(page.read)) {
        page.read++;
        page.sent.push(frame);
        page.state = shown(page.state, frame);
        if (frame.seq) page.cursor = `${page.cursor.split(":")[0]}:${frame.seq}`;
      }
      if (page.stream.closed) await connect();
    };
    return { page, bot, takeIn, sent: () => JSON.stringify(page.sent) };
  };
  type App = Awaited<ReturnType<typeof opened>>;

  const made = async (body: object) => (await team.as(tokens.owner, "POST", "/api/bots", body)).body.bot.id as string;
  const desk = await made({ name: "Desk" }), notices = await made({ name: "Notices", visibility: "everyone" });
  const done = async (who: Person, method: string, path: string, body?: unknown) => {
    const answer = await team.as(tokens[who], method, path, body);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
    return answer.body;
  };
  await done("owner", "PUT", `/api/bots/${desk}/access`, { everyone: "none", people: { [ADA.email]: "chat", [CLEO.email]: "chat" } });
  const apps = {} as Record<Person, App>;
  const others: App[] = [];
  let steps = 0, raise = "";
  /** A bot everyone sees is changed last: once somebody was sent that, all that was sent before has arrived. */
  const settled = async (of: Record<Person, App> = apps) => {
    const mark = `Notice ${++steps}.`;
    await done("owner", "PATCH", `/api/bots/${notices}`, { description: mark });
    for (const who of PEOPLE) await vi.waitFor(async () => { await of[who].takeIn(); expect(of[who].sent().includes(mark), who).toBe(true); }, { timeout: hostTimeout(20_000), interval: 50 });
  };
  const checked = async (step: string, readers: readonly Person[], without: readonly Person[] = [], of: Record<Person, App> = apps) => {
    await settled(of);
    for (const who of PEOPLE) {
      const own = await botOf(who, desk);
      expect(own === undefined, `${who}'s own list, ${step}`).toBe(without.includes(who));
      expect(of[who].bot(desk)?.tasks, `${who}'s app, ${step}`).toEqual(own?.tasks);
      expect(idsOf(own?.tasks ?? []).includes(raise), `${who}, ${step}`).toBe(readers.includes(who));
    }
  };

  try {
    for (const who of PEOPLE) apps[who] = await opened(who);
    const first = Object.fromEntries(PEOPLE.map((who) => [who, apps[who].page.cursor])) as Record<Person, string>;
    const renamed = (title: string) => done("ada", "PATCH", `/api/bots/${desk}/tasks/${raise}`, { title });
    raise = (await done("ada", "POST", `/api/bots/${desk}/tasks`, { title: "Raise, first draft" })).task.threadId;
    await checked("a private conversation is opened", ["ada"]);
    await renamed("Raise, second draft");
    await checked("it is renamed", ["ada"]);
    expect(apps.cleo.sent(), "nothing of it before it is shared").not.toContain("Raise");
    await done("ada", "POST", `/api/bots/${desk}/tasks/${raise}/share`, { with: { email: CLEO.email } });
    await checked("it is shared with Cleo", ["ada", "cleo"]);

    const people = (...list: Array<typeof CLEO>) => done("owner", "PUT", "/api/sidebar-sections/members?section=Desks", { people: list.map(({ email }) => ({ name: email.split("@")[0], email })) });
    const sharing = (level: "chat" | null) => done("owner", "PATCH", `/api/bots/${desk}/access`, { people: { [CLEO.email]: level } });
    for (const { way, before, lose, regain } of [
      { way: "the bot's sharing", before: async () => {}, lose: () => sharing(null), regain: () => sharing("chat") },
      { way: "her department", before: async () => { await done("owner", "POST", "/api/sidebar-sections", { name: "Desks", botIds: [desk] }); await people(CLEO); await sharing(null); }, lose: () => people(), regain: () => people(CLEO) },
    ]) {
      await before();
      await checked(`before Cleo loses the bot by ${way}`, ["ada", "cleo"]);
      await lose();
      await checked(`Cleo lost the bot by ${way}`, ["ada"], ["cleo"]);
      const from = apps.cleo.page.sent.length;
      await renamed(`Raise, while Cleo is out of ${way}`);
      await done("ada", "POST", `/api/bots/${desk}/tasks`, { title: `Ada alone, ${way}` });
      await done("owner", "PATCH", `/api/bots/${desk}`, { description: `Changed while Cleo is out of ${way}` });
      await checked(`it changes while Cleo has no access by ${way}`, ["ada"], ["cleo"]);
      for (const word of [desk, raise, "while Cleo is out", "Ada alone"]) expect(JSON.stringify(apps.cleo.page.sent.slice(from)), `Cleo is sent nothing of it: ${word}`).not.toContain(word);
      await renamed("Raise, third draft");
      await done("owner", "PATCH", `/api/bots/${desk}`, { description: "Back" });
      await regain();
      await checked(`Cleo has the bot again by ${way}`, ["ada", "cleo"]);
    }

    // From here nobody's access changes, so every app that comes back is sent what it missed.
    const later = Object.fromEntries(PEOPLE.map((who) => [who, { state: apps[who].page.state, cursor: apps[who].page.cursor }])) as Record<Person, { state: any; cursor: string }>;
    await done("cleo", "POST", `/api/bots/${desk}/tasks`, { title: "Cleo alone" });
    await renamed("Raise, last draft");
    await checked("Cleo opens one of her own", ["ada", "cleo"]);
    await done("ada", "DELETE", `/api/bots/${desk}/tasks/${raise}`);
    await checked("Ada deletes the one she shared", []);

    const back = {} as Record<Person, App>, start = {} as Record<Person, App>;
    for (const who of PEOPLE) {
      others.push(back[who] = await opened(who, later[who].state, later[who].cursor));
      expect(back[who].page.loads, `${who}: what was missed is replayed`).toBe(0);
      others.push(start[who] = await opened(who, initialState, first[who]));
      expect(start[who].page.loads, `${who}: across a change of access a member loads a new list`).toBe(who === "ada" || who === "cleo" ? 1 : 0);
    }
    await checked("apps that come back", [], [], back);
    await settled(start);

    // With no app open the server keeps the change only in the form nobody here is sent, so each app has to load a new list.
    const own = (await botOf("ada", desk)).tasks.find((task: { title: string }) => task.title.startsWith("Ada alone")).threadId;
    for (const one of [...Object.values(apps), ...others]) one.page.stream.close();
    await new Promise((resolve) => setTimeout(resolve, 1_000)); // the server sees them close a moment later
    await done("ada", "PATCH", `/api/bots/${desk}/tasks/${own}`, { title: "Ada alone, with every app closed" });
    await checked("it changes with every app closed", []);

    for (const who of PEOPLE) {
      const sent = [apps[who], back[who], start[who]].map((one) => one.sent()).join("\n");
      expect.soft(sent.includes("tasksPartial"), `${who} is sent whole bots cut to what they may read`).toBe(false);
      const mayNot = { owner: ["Raise", raise, "Ada alone", "Cleo alone"], ben: ["Raise", raise, "Ada alone", "Cleo alone"], ada: ["Cleo alone"], cleo: ["Ada alone", "while Cleo is out"] }[who];
      for (const word of mayNot) expect.soft(sent.includes(word), `${who} is sent nothing of: ${word}`).toBe(false);
    }
  } finally {
    for (const one of [...Object.values(apps), ...others]) one.page.stream.close();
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
