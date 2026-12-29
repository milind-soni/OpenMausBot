// A real Team Cloud: each person watches one bot twice, as today's app does (only the conversations that changed) and as
// a client that is sent the whole bot. Whatever anybody does, both must show the same bot, which is the one the server
// gives that person, and nobody's stream may name a conversation they do not see.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { openAppPage } from "./testing/app-page.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { seededRandom } from "./testing/registry-diff.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

/** Loaded by path: the server's TypeScript settings do not read the app's. */
const APP_STORE = new URL("../src/state/store.tsx", import.meta.url).href;
const TODAY = "?window=1&frames=thread&changes=any";
const PEOPLE = {
  olive: { email: "olive@acme.test", role: "owner" }, ben: { email: "ben@acme.test", role: "admin" },
  ada: { email: "ada@acme.test", role: "member" }, cleo: { email: "cleo@acme.test", role: "member" },
} as const;
type Who = keyof typeof PEOPLE;
const everyone = Object.keys(PEOPLE) as Who[];

let fx: CloudSendFixture, team: CloudTeamFixture, scout = "";
const tokens = {} as Record<Who, string>;
const as = async (who: Who, method: string, path: string, body?: unknown) => {
  const answer = await team.as(tokens[who], method, path, body);
  expect(answer.status, `${who} ${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body as any;
};
const held = async (who: Who) => ((await as(who, "GET", "/api/bots?messages=0")).bots as any[]).find((bot) => bot.id === scout);
const watch = (who: Who, query: string) => openSse(`${team.base}/api/events${query}`, { ...fx.edge, authorization: `Bearer ${tokens[who]}` });
const ofScout = (stream: SseRecorder) => stream.frames.filter((frame) => (frame.kind === "bot" && frame.bot.id === scout) || (frame.kind === "bot.deleted" && frame.botId === scout));

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-1", name: "Acme", alone: true } });
  team = fx.team!;
  for (const who of everyone) tokens[who] = (await team.pair(PEOPLE[who])).token!;
  scout = (await as("olive", "POST", "/api/bots", { name: "Scout", visibility: "everyone" })).bot.id;
}, hostTimeout(120_000));

afterAll(async () => {
  await fx?.close();
});

const opened = async (who: Who, title: string) => (await as(who, "POST", `/api/bots/${scout}/tasks`, { title })).task.threadId as string;

/** Everyone watching Scout both ways, with each change checked for all of them. */
async function watchAll() {
  const { initialState, reducer } = await import(APP_STORE);
  const at = `/api/bots/${scout}`;
  const known = {} as Record<Who, any>, today = {} as Record<Who, SseRecorder>, whole = {} as Record<Who, SseRecorder>;
  const load = async (who: Who) => { [known[who], today[who], whole[who]] = [await held(who), await watch(who, TODAY), await watch(who, "")]; };
  for (const who of everyone) await load(who);

  const shownBy = (who: Who) => ofScout(today[who]).reduce((state, frame) => frame.kind === "bot.deleted" ? { ...state, bots: [] }
    : reducer(state, { type: "botPatched", bot: frame.bot, ...(frame.tasksPartial ? { tasksPartial: true } : {}) }),
  { ...initialState, bots: [{ ...known[who], messages: [] }], selectedId: "other" }).bots[0];
  const besidesTasks = ({ tasksPartial: _partial, bot, ...frame }: any) => {
    const { tasks: _tasks, ...own } = bot ?? {};
    return { ...frame, own };
  };
  /** The conversations each person's app was sent by one change; null when a frame brought the bot whole. */
  let steps = 0;
  const carried = async (change: () => Promise<unknown>): Promise<Record<Who, string[] | null>> => {
    const from = Object.fromEntries(everyone.map((who) => [who, ofScout(today[who]).length]));
    await change();
    const mark = `step ${++steps}`;
    await as("olive", "PATCH", at, { description: mark });
    await vi.waitFor(() => { for (const who of everyone) for (const stream of [today[who], whole[who]]) expect(ofScout(stream).at(-1)?.bot?.description).toBe(mark); }, { timeout: 10_000 });
    const out = {} as Record<Who, string[] | null>;
    for (const who of everyone) {
      const now = await held(who), frames = ofScout(today[who]).slice(from[who]);
      expect(shownBy(who)?.tasks, `${mark}: ${who}'s app`).toEqual(now?.tasks);
      expect(ofScout(today[who]).map(besidesTasks), `${mark}: ${who}'s frames say the same of the bot itself`).toEqual(ofScout(whole[who]).map(besidesTasks));
      const last = ofScout(whole[who]).at(-1);
      if (now) expect(last.bot.tasks, `${mark}: ${who}'s whole bot`).toEqual(now.tasks);
      out[who] = frames.some((frame) => frame.kind === "bot" && !frame.tasksPartial) ? null : [...new Set(frames.flatMap((frame) => frame.bot?.tasks.map((task: any) => task.threadId) ?? []))] as string[];
    }
    return out;
  };
  onTestFinished(() => { for (const who of everyone) for (const stream of [today[who], whole[who]]) stream.close(); });
  return { known, today, whole, load, shownBy, carried };
}

it("sends each person only the conversations a change touched, and their app shows the bot the server gives them", async () => {
  const at = `/api/bots/${scout}`;
  const adas = await opened("ada", "Ada's own"), cleos = await opened("cleo", "Cleo's own"), old = await opened("ada", "Ada's old one");
  const { known, today, whole, load, carried } = await watchAll();
  const turn = (who: Who, threadId: string) => async () => {
    const said = async () => ((await as(who, "GET", `/api/threads/${threadId}/messages?limit=50`)).messages as any[]).length, before = await said();
    await as(who, "POST", `${at}/messages`, { text: "How is it?", threadId });
    await vi.waitFor(async () => {
      expect(await said()).toBeGreaterThanOrEqual(before + 2);
      expect((await held(who)).tasks.find((task: any) => task.threadId === threadId).busy).toBeFalsy();
    }, { timeout: 20_000, interval: 100 });
  };
  const none = { olive: [], ben: [], ada: [], cleo: [] };

  expect(await carried(async () => {}), "the first frame of a stream brings the bot whole").toEqual({ olive: null, ben: null, ada: null, cleo: null });
  expect(await carried(async () => {}), "a change of the bot alone").toEqual(none);
  expect(await carried(turn("ada", adas)), "a turn in Ada's private chat").toEqual({ ...none, ada: [adas] });
  const main = known.ada.mainThreadId as string;
  expect(await carried(turn("cleo", main)), "a turn in the Shared chat").toEqual({ olive: [main], ben: [main], ada: [main], cleo: [main] });
  let fresh = "";
  expect((await carried(async () => { fresh = await opened("cleo", "Cleo's new one"); })), "a new private chat").toEqual({ ...none, cleo: [fresh] });
  expect((await carried(() => as("cleo", "PATCH", `${at}/tasks/${fresh}`, { title: "Renamed" }))), "a new name").toEqual({ ...none, cleo: [fresh] });
  expect((await carried(() => as("cleo", "POST", `${at}/tasks/${fresh}/share`, { with: "team" }))), "shared with the team").toEqual({ olive: [fresh], ben: [fresh], ada: [fresh], cleo: [fresh] });
  expect((await carried(() => as("cleo", "POST", `${at}/tasks/${cleos}/share`, { with: { email: PEOPLE.ada.email } }))), "shared with one person: an older one, so not in front of what Ada has").toEqual({ olive: [], ben: [], ada: null, cleo: [cleos] });
  await carried(() => as("ada", "POST", `${at}/read`, { threadId: main }));
  await carried(() => as("ada", "PATCH", at, { unread: true }));
  expect((await carried(() => as("ada", "DELETE", `${at}/tasks/${old}`))).ada, "a conversation that goes").toBeNull();

  const said = JSON.stringify(everyone.filter((who) => who !== "ada").flatMap((who) => [today[who].frames, whole[who].frames]));
  expect(said, "nobody else hears of Ada's private chat").not.toContain(adas);
  await as("olive", "PATCH", at, { visibility: { people: [PEOPLE.ada.email] } });
  await vi.waitFor(() => expect(today.cleo.closed, "an app that loses the bot loads everything again").toBe(true), { timeout: 10_000 });
  expect(await held("cleo")).toBeUndefined();
  await as("olive", "PATCH", at, { visibility: "everyone" });
  for (const who of everyone) {
    today[who].close();
    whole[who].close();
    await load(who);
  }
  expect((await carried(turn("cleo", fresh))).cleo, "whole again on the new stream").toBeNull();
  expect((await carried(turn("cleo", fresh))), "and then the conversation alone").toEqual({ olive: [fresh], ben: [fresh], ada: [fresh], cleo: [fresh] });

  const missed = `${TODAY}&since=${encodeURIComponent(today.ada.frames.findLast((frame) => frame.asOf).asOf)}`;
  today.ada.close();
  await as("ada", "PATCH", `${at}/tasks/${adas}`, { title: "Renamed while away" });
  const back = await watch("ada", missed);
  await as("ada", "PATCH", `${at}/tasks/${adas}`, { title: "Renamed again" });
  const last = await back.until((frame) => frame.kind === "bot" && frame.bot.tasks.some((task: any) => task.title === "Renamed again"), 10_000);
  expect(back.frames[0], "it resumes").toMatchObject({ kind: "hello", resumed: true });
  expect(last.tasksPartial, "a stream that comes back is sent the bot whole first").toBeUndefined();
  expect(last.bot.tasks).toEqual((await held("ada")).tasks);
  back.close();
}, hostTimeout(120_000));

it("keeps what an update brought when a member's answers read before it come in after it", async () => {
  const at = `/api/bots/${scout}`, place = (cursor: string) => Number(cursor.split(":")[1]);
  const first = await opened("ada", "Before"), second = await opened("ada", "Ada's second");
  const page = await openAppPage(), plain = await openAppPage({ olderCopies: false }), pages = [page, plain];
  const stream = await watch("ada", TODAY);
  onTestFinished(() => stream.close());
  const list = await as("ada", "GET", "/api/bots?messages=0");
  for (const each of pages) each.list(list);
  await as("olive", "PATCH", at, { description: "First" });
  await stream.until((frame) => frame.kind === "bot" && frame.bot.description === "First", 10_000);

  const answers = {
    opened: await as("ada", "POST", `${at}/tasks/${second}?messages=5`),
    changed: await as("ada", "PATCH", at, { unread: false }),
    list: await as("ada", "GET", "/api/bots?messages=0"),
  };
  const read = [answers.opened.bot.asOf, answers.changed.bot.asOf, answers.list.cursor, answers.list.bots.find((bot: any) => bot.id === scout).asOf];
  expect(read.map((cursor) => typeof cursor), "every answer says when it was read").toEqual(read.map(() => "string"));
  await as("ada", "PATCH", `${at}/tasks/${first}`, { title: "After" });
  const third = await opened("ada", "Ada's third");
  await as("olive", "PATCH", at, { description: "Last" });
  await stream.until((frame) => frame.kind === "bot" && frame.bot.description === "Last", 10_000);
  const frames = ofScout(stream), late = frames.filter((frame) => place(frame.asOf) > Math.max(...read.map(place)));
  expect(late.map((frame) => frame.tasksPartial), "a new name, a new chat and a new description, as conversations alone").toEqual(late.map(() => true));
  expect(late.flatMap((frame) => frame.bot.tasks.map((task: any) => task.threadId))).toEqual(expect.arrayContaining([first, third]));

  const now = await held("ada"), shown = { description: "Last", tasks: now.tasks };
  const nameOfFirst = (each: typeof page) => each.bot(scout).tasks.find((task: any) => task.threadId === first).title;
  for (const each of pages) for (const frame of frames) each.frame(frame);
  for (const each of pages) expect(each.bot(scout)).toMatchObject(shown);
  for (const how of ["opened", "changed"] as const) {
    page[how](answers[how]);
    expect(page.bot(scout), how).toMatchObject(shown);
    plain[how](answers[how]);
    expect(nameOfFirst(plain), `${how}: the answer does hold the old name`).toBe("Before");
  }
  // The app holds the frames that come in while it reads a list, and applies them after it.
  page.list(answers.list);
  expect(nameOfFirst(page)).toBe("Before");
  for (const frame of late) page.frame(frame);
  expect(page.bot(scout), "list").toMatchObject(shown);
  for (const how of ["opened", "changed"] as const) {
    page[how](answers[how]);
    expect(page.bot(scout), `${how}, after the list`).toMatchObject(shown);
  }
}, hostTimeout(60_000));

it("shows everyone the bot the server gives them after each of many random changes", async () => {
  const at = `/api/bots/${scout}`, rng = seededRandom(20_261_229);
  const { today, whole, load, carried } = await watchAll();
  const mine = async (who: Who) => ((await held(who)).tasks as any[]).filter((task) => task.private === true).map((task) => task.threadId as string);
  let made = 0;
  for (let step = 0; step < 60; step++) {
    const who = rng.pick(everyone)!, own = await mine(who), shown = ((await held(who)).tasks as any[]).map((task) => task.threadId as string);
    const one = own.length ? rng.pick(own)! : null, any = rng.pick(shown)!;
    const op = rng.pick(["open", "open", "rename", "archive", "unarchive", "delete", "share team", "share one", "read", "read list", "unread", "come back"] as const);
    if (op === "come back") {
      today[who].close();
      whole[who].close();
      await load(who);
      continue;
    }
    await carried(async () => {
      if (op === "open") await opened(who, `Topic ${++made}`);
      else if (op === "read") await as(who, "POST", `${at}/read`, { threadId: any });
      else if (op === "read list") await as(who, "POST", `${at}/read`, { threadId: any, threadIds: shown.slice(0, 5) });
      else if (op === "unread") await as(who, "PATCH", at, { unread: true });
      else if (one === null) return;
      else if (op === "rename") await as(who, "PATCH", `${at}/tasks/${one}`, { title: `Renamed ${step}` });
      else if (op === "archive") await as(who, "PATCH", `${at}/tasks/${one}`, { archivedAt: Date.now() });
      else if (op === "unarchive") await as(who, "PATCH", `${at}/tasks/${one}`, { archivedAt: null });
      else if (op === "delete") await as(who, "DELETE", `${at}/tasks/${one}`);
      else if (op === "share team") await as(who, "POST", `${at}/tasks/${one}/share`, { with: "team" });
      else await as(who, "POST", `${at}/tasks/${one}/share`, { with: { email: PEOPLE[rng.pick(everyone.filter((other) => other !== who))!].email } });
    });
  }
}, hostTimeout(120_000));
