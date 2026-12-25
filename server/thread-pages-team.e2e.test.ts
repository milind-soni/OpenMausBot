// Paged conversation lists on a Team Cloud: every list is cut from what that person's own snapshot shows, the new
// routes are an owner's or an admin's only, and a delete is told only to those who could read the conversation.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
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
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-pages", name: "Acme", alone: true } });
  team = fx.team!;
  tokens.owner = (await team.pair(OWNER)).token!;
  tokens.ada = (await team.pair(ADA)).token!;
  tokens.cleo = (await team.pair(CLEO)).token!;
  tokens.ben = (await team.pair(BEN)).token!;
  const created = await team.as(tokens.owner, "POST", "/api/bots", { name: "Scout", visibility: "everyone" });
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

it("the new routes are an owner's or an admin's only: a member is refused", async () => {
  for (const who of ["ada", "cleo"] as const) {
    for (const path of [`/threads?state=open`, `/threads?q=payroll`, `/threads/unread`, `/threads/${adaPrivate}`]) {
      expect((await get(who, `/api/bots/${scout.id}${path}`)).status, `${who} ${path}`).toBe(403);
    }
  }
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
