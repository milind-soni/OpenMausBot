// Real server: the same changes watched at once by a window of today's app, by one of an app released before it, and by a
// client that asks for whole bots. All three must show the bot the server holds, and the released app is told as it was.
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { orderedThreadList } from "../packages/phone-protocol/src/thread-list.ts";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";
import { openSse } from "./testing/sse.ts";

/** Loaded by path: the server's TypeScript settings do not read the app's. */
const APP_STORE = new URL("../src/state/store.tsx", import.meta.url).href;
/** What each asks for when it opens the live events. */
const TODAY = "?frames=thread&changes=any", RELEASED = "?frames=thread", WHOLE = "";

/** How a released app puts a partial frame into the bot it has. */
function releasedWholeFrame(known: any, bot: any) {
  const changed = new Map(bot.tasks.map((task: any) => [task.threadId, task]));
  const tasks = known.tasks.map((task: any) => { const next = changed.get(task.threadId); changed.delete(task.threadId); return next ?? task; });
  return { ...bot, tasks: [...tasks, ...changed.values()] };
}

const apiOf = (url: string) => async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${url}${path}`, { method, headers: { origin: url, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json() as any;
  expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
  return result;
};

it("sends only the conversations a change touched, and every app ends with the bot the server holds", async () => {
  const { initialState, reducer } = await import(APP_STORE);
  const fixture = await launchVerificationServer({ ...process.env });
  onTestFinished(() => fixture.close());
  const { url } = fixture.info;
  const control = (args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const api = apiOf(url);
  const { bot } = await control(["new-bot", "--name", "Maus"]);
  const at = `/api/bots/${bot.id}`;
  const held = async () => ((await api("GET", "/api/bots?messages=0")).bots as any[]).find((one) => one.id === bot.id);
  const made = async (body: object) => (await api("POST", `${at}/tasks`, body)).task.threadId as string;
  const main = (await held()).threadId as string;
  const first = await made({ title: "First", select: false }), second = await made({ title: "Second", select: false });
  expect((await control(["send", "--bot", bot.id, "--task", second, "--text", "Reply with one line."])).success).toBe(true);
  expect((await control(["wait", "--bot", bot.id, "--task", second, "--timeout", "30"])).status).toBe("settled");

  const known = await held();
  const open = (query: string, cursor?: string) => openSse(`${url}/api/events${query}`, { origin: url, ...(cursor ? { "last-event-id": cursor } : {}) });
  const [today, released, whole] = [await open(TODAY), await open(RELEASED), await open(WHOLE)];
  // Pages its conversations, so it is sent every kind of frame these changes make.
  const every = await open(`${TODAY}&threads=page`);
  const framesOf = (stream: { frames: any[] }) => stream.frames.filter((frame) => frame.kind === "bot" && frame.bot.id === bot.id);
  const shownBy = (frames: any[], from = known) => frames.reduce((state, frame) =>
    reducer(state, { type: "botPatched", bot: frame.bot, ...(frame.tasksPartial ? { tasksPartial: true } : {}) }),
  { ...initialState, bots: [{ ...from, messages: [] }], selectedId: "other" }).bots[0];
  const releasedBy = (frames: any[]) => frames.reduce((seen, frame) => frame.tasksPartial ? releasedWholeFrame(seen, frame.bot) : frame.bot, known);

  const besidesTasks = ({ seq, bot: { tasks: _tasks, ...own } }: any) => ({ seq, ...own });
  /** Runs one change and gives the conversations its frames carried to today's app and to a released one, each null when one came whole. */
  let steps = 0;
  const carried = async (change: () => Promise<unknown>): Promise<Array<string[] | null>> => {
    const from = framesOf(today).length;
    await change();
    // A frame of a later change on every stream: everything this one sent has arrived.
    const mark = `step ${++steps}`;
    await api("PATCH", at, { description: mark });
    await vi.waitFor(() => { for (const stream of [today, released, whole]) expect(framesOf(stream).at(-1)?.bot.description).toBe(mark); }, { timeout: 10_000 });
    const upTo = framesOf(today).findIndex((frame) => frame.bot.description === mark);
    const now = await held();
    expect(shownBy(framesOf(today)).tasks, "today's app").toEqual(now.tasks);
    expect(shownBy(framesOf(whole)).tasks, "an app that takes whole bots").toEqual(now.tasks);
    expect(orderedThreadList(releasedBy(framesOf(released)).tasks), "a released app's list").toEqual(orderedThreadList(now.tasks));
    expect(framesOf(whole).every((frame) => frame.tasksPartial === undefined && frame.bot.tasks.length > 0)).toBe(true);
    const own = (stream: { frames: any[] }) => framesOf(stream).slice(from, upTo + 1).map(besidesTasks);
    expect([own(today), own(released)], "every form says the same of the bot itself").toEqual([own(whole), own(whole)]);
    return [today, released].map((stream) => {
      const frames = framesOf(stream).slice(from, upTo);
      return frames.some((frame) => !frame.tasksPartial) ? null : [...new Set(frames.flatMap((frame) => frame.bot.tasks.map((task: any) => task.threadId)))] as string[];
    });
  };

  try {
    let third = "", fork = "", project = "";
    expect(await carried(async () => { third = await made({ title: "Third", select: false }); })).toEqual([[third], null]);
    expect(await carried(async () => { fork = (await api("POST", `${at}/tasks/${second}/forks`, { latest: true })).task.threadId; })).toEqual([[fork], null]);
    expect(await carried(() => api("POST", `${at}/tasks/${third}?messages=0`))).toEqual([[third], null]);
    expect(await carried(() => api("PATCH", at, { name: "Maus 2" }))).toEqual([[], null]);
    expect(await carried(() => api("PATCH", `${at}/profile`, { title: "Planner" }))).toEqual([[], null]);
    expect(await carried(async () => { project = (await api("POST", `${at}/projects`, { name: "Launch" })).project.id; })).toEqual([[], null]);
    expect(await carried(() => api("PATCH", `${at}/tasks/${first}`, { projectId: project }))).toEqual([[first], [first]]);
    expect(await carried(() => api("PATCH", `${at}/projects/${project}`, { name: "Launch day" }))).toEqual([[], null]);
    expect(await carried(() => api("DELETE", `${at}/projects/${project}`))).toEqual([[first], null]);
    // The main conversation shows under the bot's own title, so a move of it touches the old one and the new.
    expect(await carried(() => api("PATCH", at, { mainThreadChoice: first }))).toEqual([null, null]);
    expect((await held()).mainThreadId).toBe(first);
    // Every conversation without a model of its own shows the bot's, and one deleted is known only by its absence.
    expect(await carried(() => api("PATCH", `${at}/model`, { instanceId: "claude", model: "claude-haiku-4-5" }))).toEqual([null, null]);
    expect(await carried(() => api("DELETE", `${at}/tasks/${fork}`))).toEqual([null, null]);
    expect((await held()).tasks.map((task: any) => task.threadId)).toEqual([third, second, first, main]);

    // A computer sends its chats: one that is new here, then more of one held here.
    const before = await held();
    const opened = await open(TODAY);
    const { cursor } = await opened.until((frame) => frame.kind === "hello");
    opened.close();
    const sent = async (threadId: string, rows: any[], task: object) => {
      const at = Date.now() + 60_000, row = { id: `sent-${threadId}`, at, parentId: rows.at(-1)?.id ?? null, role: "user", kind: "text", text: "From the computer" };
      const answer = await api("POST", "/api/cloud-send/chats", { v: 1, dataDir: "/elsewhere/.openmausbot",
        conversations: [{ bot: bot.id, threadId, task, rows: [...rows, row], leaf: row.id, sent: rows.length > 0 }] });
      expect(answer).toMatchObject({ accepted: [threadId], messages: 1 });
      expect((await held()).tasks.find((task: any) => task.threadId === threadId).updatedAt).toBe(at);
    };
    expect(await carried(() => sent("sent-thread", [], { threadId: "sent-thread", title: "Sent", createdAt: Date.now() }))).toEqual([null, null]);
    const page = await api("GET", `/api/cloud-send/chats/rows?thread=${second}&after=0`);
    expect(await carried(() => sent(second, page.rows, page.task))).toEqual([[second], null]);
    const everyApp = [`${TODAY}&replay=merged`, TODAY, `${RELEASED}&replay=merged`, RELEASED, WHOLE];
    for (const query of everyApp) {
      const back = await open(query, cursor);
      try {
        expect(await back.until((frame) => frame.kind === "hello")).toMatchObject({ resumed: true });
        await back.until((frame) => frame.kind === "bot" && frame.bot.description === `step ${steps}`);
        expect(shownBy(framesOf(back), before).tasks, `an app that comes back, ${query || "whole bots"}`).toEqual((await held()).tasks);
      } finally { back.close(); }
    }

    // One number per change whichever form a stream takes, so neither form shortens how far back a stream can resume.
    const last = (await every.until((frame) => frame.kind === "bot" && frame.bot.description === `step ${steps}`)).seq as number;
    const numbers = (stream: { frames: any[] }) => stream.frames.map((frame) => frame.seq as number).filter((seq) => seq <= last);
    const all = numbers(every);
    expect(all, "none used up without a frame").toEqual(all.map((_, at) => all[0]! + at));
    const live = every.frames.filter((frame) => frame.seq <= last && frame.kind !== "thread.deleted").map((frame) => frame.seq as number);
    expect(live.length).toBe(all.length - 1);
    for (const stream of [today, released, whole]) expect(numbers(stream)).toEqual(live);
    const [id, from] = cursor.split(":") as [string, string];
    const missed = live.filter((seq) => seq > Number(from));
    expect(missed.length).toBeGreaterThan(3);
    for (const query of everyApp) for (const seen of [Number(from), ...missed.slice(0, -1)]) {
      const back = await open(query, `${id}:${seen}`);
      try {
        expect(await back.until((frame) => frame.kind === "hello")).toMatchObject({ resumed: true });
        await back.until((frame) => frame.seq === live.at(-1));
        expect(numbers(back), `after ${seen}, ${query || "whole bots"}`).toEqual(live.filter((seq) => seq > seen));
      } finally { back.close(); }
    }
  } finally {
    for (const stream of [today, released, whole, every]) stream.close();
  }
}, 120_000);

it("sends a change to thousands of finished runs without them to an app that leaves them out of its lists", async () => {
  const { initialState, reducer } = await import(APP_STORE);
  const RUNS = 3_000, server = await launchRestartableServer(), { url } = server, api = apiOf(url);
  const streams: Array<Awaited<ReturnType<typeof openSse>>> = [];
  try {
    const { id } = (await api("POST", "/api/bots", { name: "Maus" })).bot;
    for (const title of ["First", "Second", "Third"]) await api("POST", `/api/bots/${id}/tasks`, { title, select: false });
    await server.stop();
    const file = join(server.dataDir, "bots.json"), bots = JSON.parse(readFileSync(file, "utf8")), saved = bots.find((bot: any) => bot.id === id);
    const run = saved.tasks[0], ordinary = saved.tasks.length;
    for (let n = 0; n < RUNS; n++) saved.tasks.push({ ...run, id: randomUUID(), threadId: randomUUID(), title: `Morning check ${n}`, routineRunId: randomUUID() });
    for (const task of saved.tasks) task.modelSelection = { ...saved.modelSelection, model: "claude-haiku-4-5" };
    writeFileSync(file, JSON.stringify(bots));
    await server.start();

    const open = async (query: string, cursor?: string) => {
      const stream = await openSse(`${url}/api/events${query}`, { origin: url, ...(cursor ? { "last-event-id": cursor } : {}) });
      streams.push(stream);
      return { stream, resumed: (await stream.until((frame) => frame.kind === "hello")).resumed as boolean };
    };
    // Nobody is here who takes the whole bot, so it is not made: an app that does loads its list again.
    const { cursor } = await api("GET", "/api/bots?messages=0");
    await api("PATCH", `/api/bots/${id}`, { description: "Before" });
    for (const [query, resumes] of [[TODAY, true], [RELEASED, false], [WHOLE, false]] as const) {
      const { stream, resumed } = await open(query, cursor);
      stream.close();
      expect(resumed, query || "whole bots").toBe(resumes);
    }

    const listed = async (query: string) => ((await api("GET", `/api/bots?messages=0${query}`)).bots as any[]).find((bot) => bot.id === id);
    /** What each asks for, the last of them an app from before lists left finished runs out. */
    const clients = [[`${TODAY}&runs=active&replay=merged`, "&runs=active"], [`${RELEASED}&runs=active&replay=merged`, "&runs=active"], [RELEASED, ""], [WHOLE, ""]] as const;
    const known: any[] = [], watching: Array<(typeof streams)[number]> = [];
    for (const [events, list] of clients) {
      watching.push((await open(events)).stream);
      known.push(await listed(list));
    }
    expect(known.map((bot) => bot.tasks.length)).toEqual([ordinary, ordinary, ordinary + RUNS, ordinary + RUNS]);
    expect(await api("POST", `/api/bots/${id}/threads/follow-model`, {})).toMatchObject({ switched: ordinary + RUNS });
    await api("PATCH", `/api/bots/${id}`, { description: "After" });

    /** What each shows once it has heard of `description`, from what it last showed. */
    const hears = async (stream: (typeof streams)[number], index: number, description: string) => {
      const last = await stream.until((frame) => frame.kind === "bot" && frame.bot.description === description);
      const frames = stream.frames.filter((frame) => frame.kind === "bot" && frame.bot.id === id), [events, list] = clients[index]!;
      const shown = frames.reduce((state, frame) => reducer(state, { type: "botPatched", bot: frame.bot, ...(frame.tasksPartial ? { tasksPartial: true } : {}) }),
        { ...initialState, bots: [{ ...known[index], messages: [] }], selectedId: "other" }).bots[0];
      const now = await listed(list);
      expect(now.tasks.every((task: any) => task.followsBotModel)).toBe(true);
      expect(shown.tasks, events || "whole bots").toEqual(now.tasks);
      expect(shown.threadCounts).toEqual(now.threadCounts);
      if (list) expect(JSON.stringify(frames).length, "a few conversations, not thousands").toBeLessThan(20_000);
      known[index] = shown;
      return last.asOf as string;
    };
    const seen: string[] = [];
    for (const [index, stream] of watching.entries()) seen.push(await hears(stream, index, "After"));

    // One that has just closed is still sent all it missed.
    for (const stream of watching) stream.close();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await api("PATCH", `/api/bots/${id}`, { description: "While they were away" });
    for (const [index, [events]] of clients.entries()) {
      const { stream, resumed } = await open(events, seen[index]);
      expect(resumed, events || "whole bots").toBe(true);
      await hears(stream, index, "While they were away");
    }
  } finally {
    for (const stream of streams) stream.close();
    await server.close();
  }
}, 120_000);

it("says on every answer with a bot how far the live events were when it was read, and on every frame about one where it stands", async () => {
  const fixture = await launchVerificationServer({ ...process.env });
  onTestFinished(() => fixture.close());
  const { url } = fixture.info, api = apiOf(url);
  const { bot } = await api("POST", "/api/bots", { name: "Maus" }), at = `/api/bots/${bot.id}`;
  const thread = (await api("POST", `${at}/tasks`, { title: "Second", select: false })).task.threadId;
  const stream = await openSse(`${url}/api/events${TODAY}&runs=active`, { origin: url });
  try {
    const id = (await stream.until((frame) => frame.kind === "hello")).cursor.split(":")[0];
    const readAt = (copy: any) => { expect(copy.asOf).toMatch(new RegExp(`^${id}:\\d+$`)); return Number(copy.asOf.split(":")[1]); };
    for (const [method, path, body] of [["POST", `${at}/tasks`, { title: "Third" }], ["POST", `${at}/tasks/${thread}?messages=3`], ["PATCH", at, { name: "Maus 2" }],
      ["PATCH", `${at}/tasks/${thread}`, { title: "Renamed" }], ["DELETE", `${at}/tasks/${thread}`]] as const) {
      const from = stream.frames.length, answer = await api(method, path, body);
      await vi.waitFor(() => expect(stream.frames.slice(from).filter((frame) => frame.kind === "bot")).not.toHaveLength(0), { timeout: 10_000 });
      const told = stream.frames.slice(from).find((frame) => frame.kind === "bot");
      expect(readAt(answer.bot), `${method} ${path}`).toBeGreaterThanOrEqual(told.seq);
    }
    for (const path of ["/api/bots?messages=0", "/api/bots?messages=0&runs=active"]) {
      const { bots, cursor } = await api("GET", path);
      for (const one of bots) expect(one.asOf, path).toBe(cursor);
    }
    expect(readAt((await api("GET", `${at}?messages=0`)).bot)).toBeGreaterThanOrEqual(stream.frames.at(-1).seq);
    await api("DELETE", at);
    await stream.until((frame) => frame.kind === "bot.deleted");
    const about = stream.frames.filter((frame) => ["bot", "thread.deleted", "bot.deleted"].includes(frame.kind));
    expect(new Set(about.map((frame) => frame.kind)).size).toBe(3);
    // The bot in a frame is as released apps know it: one of its fields that changed every time would redraw what they show.
    for (const frame of about) expect([frame.asOf, frame.bot?.asOf]).toEqual([`${id}:${frame.seq}`, undefined]);
  } finally {
    stream.close();
  }
}, 120_000);
