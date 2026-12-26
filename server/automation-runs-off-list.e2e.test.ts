// Real server and the repository's fake Claude: what a client that asked for no finished automation runs
// (`?runs=active`) is sent, against one that did not ask, and what the app makes of it.
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { launchVerificationServer } from "../scripts/control-omb.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;
let url = "", botId = "", fenceBot = "", routineId = "";
let fences = 0;
/** One stream as every client opened it before, one that takes a change as its thread alone, and the app's own. */
let plain: SseRecorder, cut: SseRecorder;
/** The conversations of three finished runs, oldest first. */
const runs: string[] = [];

const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${url}${path}`, { method, headers: { origin: url, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const api = async (method: string, path: string, body?: unknown) => {
  const result = await call(method, path, body);
  expect(result.status, `${method} ${path} ${JSON.stringify(result.body)}`).toBeLessThan(300);
  return result.body;
};
const listed = async (query = "") => ((await api("GET", `/api/bots?messages=0${query}`)).bots as any[]).find((bot) => bot.id === botId);
const idsOf = (bot: any): string[] => bot.tasks.map((task: any) => task.threadId);

async function runOnce(): Promise<string> {
  const id = (await api("POST", `/api/routines/${routineId}/run`)).run.id;
  let run: any;
  await vi.waitFor(async () => {
    run = ((await api("GET", "/api/routines")).runs as any[]).find((candidate) => candidate.id === id);
    expect(["completed", "failed"]).toContain(run?.status);
  }, { timeout: 60_000, interval: 50 });
  await vi.waitFor(async () => expect((await listed()).tasks.find((task: any) => task.threadId === run.threadId)?.busy).toBe(false), { timeout: 30_000, interval: 50 });
  return run.threadId as string;
}

/** Frames arrive in order: once a stream shows a later frame for another bot, everything `act` sent it has arrived. */
async function framesDuring(act: () => Promise<unknown>): Promise<{ plain: any[]; cut: any[] }> {
  const from = [plain.frames.length, cut.frames.length];
  await act();
  const name = `Fence ${++fences}`;
  await api("PATCH", `/api/bots/${fenceBot}`, { name });
  await Promise.all([plain, cut].map((stream) => stream.until((frame) => frame.kind === "bot" && frame.bot?.id === fenceBot && frame.bot.name === name)));
  const ours = (frame: any) => frame.botId === botId || frame.bot?.id === botId;
  return { plain: plain.frames.slice(from[0]).filter(ours), cut: cut.frames.slice(from[1]).filter(ours) };
}
/** A change every client is sent as a whole bot: a conversation that goes. */
const deleteOne = async () => { await api("DELETE", `/api/bots/${botId}/tasks/${(await api("POST", `/api/bots/${botId}/tasks`, { title: "Scratch" })).task.threadId}`); };
const whole = (frames: any[]) => frames.filter((frame) => frame.kind === "bot" && !frame.tasksPartial);

beforeAll(async () => {
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_STREAM_CADENCE: "2:20" });
  url = fixture.info.url;
  botId = (await api("POST", "/api/bots", { name: "Morning" })).bot.id;
  fenceBot = (await api("POST", "/api/bots", { name: "Fence" })).bot.id;
  routineId = (await api("POST", "/api/routines", { name: "Morning check", prompt: "Look at the list.", botId, sameConversation: false, schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 } })).routine.id;
  for (let i = 0; i < 3; i++) runs.push(await runOnce());
  expect(new Set(runs).size).toBe(3);
  plain = await openSse(`${url}/api/events`, { origin: url });
  cut = await openSse(`${url}/api/events?frames=thread&runs=active`, { origin: url });
  await Promise.all([plain, cut].map((stream) => stream.until((frame) => frame.kind === "hello")));
}, 180_000);

afterAll(async () => {
  plain?.close();
  cut?.close();
  await fixture?.close();
});

it("leaves the finished runs out of the list only for a client that asked, says so, and hands one over by id", async () => {
  const all = await listed();
  expect(all).not.toHaveProperty("threadCounts");
  expect(idsOf(all)).toEqual(expect.arrayContaining(runs));
  const without = await listed("&runs=active");
  expect(idsOf(without)).toEqual(idsOf(all).filter((id) => !runs.includes(id)));
  expect(without.threadCounts).toMatchObject({ runs: 3, settledMore: 0 });
  const { threadCounts: _counts, tasks: sent, ...rest } = without;
  const { tasks: known, ...restOfAll } = all;
  expect(rest, "nothing else about the bot differs").toEqual(restOfAll);
  for (const task of sent) expect(task).toEqual(known.find((candidate: any) => candidate.threadId === task.threadId));
  expect((await api("GET", `/api/bots/${botId}/threads/${runs[0]}`)).thread).toEqual(known.find((task: any) => task.threadId === runs[0]));
  // The app asks for each bot on the person's own chat too, which only a Team Cloud has.
  expect(await listed("&runs=active&own=1"), "somebody working alone gets the same list").toEqual(without);
  expect(await api("GET", "/api/bots?messages=0&runs=active&own=1")).not.toHaveProperty("home");
  expect((await listed("&threads=page&runs=active")).tasks, "a client that pages its lists gets the page").toEqual((await listed("&threads=page")).tasks);
  // A list that lacks nothing says nothing.
  const fence = ((await api("GET", "/api/bots?messages=0&runs=active")).bots as any[]).find((bot) => bot.id === fenceBot);
  expect(fence).not.toHaveProperty("threadCounts");
}, 60_000);

it("sends every conversation of a bot in the answer to filing it in a department, which carries no such mark", async () => {
  const filed = await api("POST", "/api/sidebar-sections", { name: "Mornings", botIds: [fenceBot, botId] });
  expect(idsOf(filed.bots.find((bot: any) => bot.id === botId))).toEqual(idsOf(await listed()));
  const moved = await api("PUT", "/api/sidebar-sections/bots?section=Mornings", { addBotIds: [], removeBotIds: [botId] });
  expect(idsOf(moved.bots.find((bot: any) => bot.id === botId))).toEqual(idsOf(await listed()));
}, 60_000);

it("sends a pinned run and the open one, and leaves them out again after", async () => {
  await api("PATCH", `/api/bots/${botId}/tasks/${runs[1]}`, { pinned: true });
  expect(idsOf(await listed("&runs=active")).filter((id) => runs.includes(id))).toEqual([runs[1]]);
  await api("PATCH", `/api/bots/${botId}/tasks/${runs[1]}`, { pinned: false });
  const before = (await listed()).threadId as string;
  await api("POST", `/api/bots/${botId}/tasks/${runs[2]}`);
  const opened = await listed("&runs=active");
  expect(opened.threadId).toBe(runs[2]);
  expect(idsOf(opened).filter((id) => runs.includes(id))).toEqual([runs[2]]);
  await api("POST", `/api/bots/${botId}/tasks/${before}`);
  expect(idsOf(await listed("&runs=active")).filter((id) => runs.includes(id))).toEqual([]);
}, 60_000);

it("cuts whole bot frames the same way, on that stream alone, and never a frame of one changed thread", async () => {
  const frames = await framesDuring(async () => {
    await deleteOne();
    await api("PATCH", `/api/bots/${botId}/tasks/${runs[0]}`, { title: "The first look" });
  });
  expect(whole(frames.plain).length).toBeGreaterThan(0);
  for (const frame of whole(frames.plain)) {
    expect(idsOf(frame.bot)).toEqual(expect.arrayContaining(runs));
    expect(frame.bot).not.toHaveProperty("threadCounts");
  }
  expect(whole(frames.cut).length).toBeGreaterThan(0);
  for (const frame of whole(frames.cut)) {
    expect(idsOf(frame.bot).filter((id) => runs.includes(id))).toEqual([]);
    expect(frame.bot.threadCounts).toMatchObject({ runs: 3 });
  }
  const renamed = frames.cut.filter((frame) => frame.tasksPartial);
  expect(renamed.flatMap((frame) => idsOf(frame.bot))).toContain(runs[0]);
  for (const frame of renamed) expect(frame.bot).not.toHaveProperty("threadCounts");
}, 60_000);

it("the app keeps a run it saw work after the run finishes, and drops it only when it is deleted", async () => {
  // The server suite cannot type-import the desktop app (separate tsconfig), so its reducer loads at run time.
  const desktop = await import(pathToFileURL(join(ROOT, "src", "state", "store.tsx")).href);
  let app = { ...desktop.initialState, bots: [await listed("&runs=active")], selectedId: botId };
  const apply = (frames: any[]) => {
    for (const frame of frames) {
      if (frame.kind === "bot") app = desktop.reducer(app, { type: "botPatched", bot: frame.bot, ...(frame.tasksPartial ? { tasksPartial: true } : {}) });
      if (frame.kind === "thread.deleted") app = desktop.reducer(app, { type: "threadsDeleted", botId: frame.botId, threadIds: frame.threadIds });
    }
  };
  const held = (threadId: string) => app.bots[0].tasks.find((task: any) => task.threadId === threadId);
  let fresh = "";
  apply((await framesDuring(async () => { fresh = await runOnce(); })).cut);
  expect(held(fresh)).toMatchObject({ routineRunId: expect.any(String), busy: false });
  apply((await framesDuring(deleteOne)).cut);
  expect(held(fresh), "a list without it does not delete it").toMatchObject({ busy: false });

  // Opened here, then deleted somewhere else: the deletion comes before the bot's own frame, which moves the chat.
  await framesDuring(async () => { app = desktop.reducer(app, { type: "taskSwitched", bot: (await api("POST", `/api/bots/${botId}/tasks/${fresh}`)).bot }); });
  expect(app.bots[0].threadId).toBe(fresh);
  const { cut: gone, plain: before } = await framesDuring(() => api("DELETE", `/api/bots/${botId}/tasks/${fresh}`));
  expect(before.some((frame) => frame.kind === "thread.deleted"), "a client that did not ask is sent no such frame").toBe(false);
  expect(gone.map((frame) => frame.kind).filter((kind, i, kinds) => kinds.indexOf(kind) === i)).toEqual(["thread.deleted", "bot"]);
  apply(gone);
  expect(held(fresh)).toBeUndefined();
  expect(app.bots[0].threadId).not.toBe(fresh);
  expect((await call("GET", `/api/bots/${botId}/threads/${fresh}`)).status).toBe(410);
}, 120_000);

it("a stream that comes back after a long drop hears what was deleted and still gets no finished run", async () => {
  const [kept, gone] = [await runOnce(), await runOnce()];
  const both = "/api/events?screens=off&frames=thread&runs=active&replay=merged";
  const first = await openSse(`${url}${both}`, { origin: url });
  await first.until((frame) => frame.kind === "hello");
  const start = first.frames.find((frame) => frame.kind === "hello").cursor as string;
  first.close();

  let chat = "", counted = 0;
  const live = (await framesDuring(async () => {
    chat = (await api("POST", `/api/bots/${botId}/tasks`, { title: "Harbour" })).task.threadId;
    await api("POST", `/api/bots/${botId}/messages`, { text: "Write a line about the harbour.", threadId: chat });
    await vi.waitFor(async () => expect((await listed()).tasks.find((task: any) => task.threadId === chat)).toMatchObject({ busy: false, unread: true }), { timeout: 30_000, interval: 50 });
    counted = (await listed("&runs=active")).threadCounts.runs;
    await api("DELETE", `/api/bots/${botId}/tasks/${gone}`);
    const order = ((await api("GET", "/api/bots?messages=0")).bots as any[]).map((bot) => bot.id);
    for (let i = 0; i < 520; i++) await api("PUT", "/api/bots/order", { botIds: order.reverse() });
    await deleteOne();
  })).cut;

  const back = await openSse(`${url}${both}&since=${encodeURIComponent(start)}`, { origin: url });
  try {
    await back.until((frame) => frame.kind === "bot" && frame.bot?.name === `Fence ${fences}`);
    expect(back.frames.find((frame) => frame.kind === "hello")).toMatchObject({ resumed: true });
    const ours = back.frames.filter((frame) => frame.botId === botId || frame.bot?.id === botId);
    expect(ours.at(-1).seq - Number(start.split(":")[1]), "longer than a drop that is always replayed").toBeGreaterThan(500);
    expect(ours, "the same frames as a stream that never dropped").toEqual(live.filter((frame) => frame.seq !== undefined));
    expect(whole(ours).length).toBeGreaterThan(1);
    for (const frame of whole(ours)) {
      expect(idsOf(frame.bot)).not.toContain(kept);
      expect(frame.bot.threadCounts.runs).toBeGreaterThan(0);
    }
    const words = (frames: any[]) => frames.filter((frame) => frame.event?.type === "content.delta" && frame.event.threadId === chat).map((frame) => frame.event.delta as string);
    expect(words(back.frames).join("")).toBe(words(cut.frames).join(""));
    expect(words(back.frames)).toHaveLength(1);
    expect(words(cut.frames).length).toBeGreaterThan(1);
    const deleted = ours.findIndex((frame) => frame.kind === "thread.deleted" && frame.threadIds.includes(gone));
    expect(deleted).toBeGreaterThanOrEqual(0);
    expect(whole(ours.slice(deleted))[0].bot.threadCounts.runs, "its own frame comes after").toBe(counted - 1);
  } finally { back.close(); }
}, 120_000);
