// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../../shared/runtime-events";
import type { LiveCallState, ServerFrame } from "../../shared/wire";
import type { AppState, BotAnnouncement } from "./store";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const bot: BotAnnouncement = {
  id: "bot", threadId: "thread", name: "Fixture", title: "", description: "",
  notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "fake", model: "m" },
  tasks: [{ threadId: "thread", title: "Thread", createdAt: 1, approvalMode: "ask" }],
};
const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
const answers: Record<string, unknown> = {
  "/api/instances": { instances: [] },
  "/api/config": {},
  "/api/routines": { routines: [], runs: [] },
  "/api/webhooks": { webhooks: [], attempts: [] },
};

const { StoreProvider, useStore } = await import("./store");
const { listenLiveFrames } = await import("@/lib/live-events");

let renders = 0;
/** The bot as the list has it. */
let listed: BotAnnouncement = bot;
/** Paths the server answers 404 for. */
const gone = new Set<string>();
const act = {} as Pick<ReturnType<typeof useStore>, "dispatch">;
let seen!: AppState;
function Probe() {
  const store = useStore();
  seen = store.state;
  act.dispatch = store.dispatch;
  renders++;
  return null;
}
let root: Root;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const stream = () => FixtureEventSource.opened[0];
let cursor = 0;
const send = async (frame: ServerFrame) => {
  stream().send(frame, `run:${++cursor}`);
  await settle();
};

beforeAll(async () => {
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (path: string) => gone.has(path.split("?")[0]!) ? Promise.resolve(new Response(JSON.stringify({ error: "no such thread" }), { status: 404 })) : path.startsWith("/api/bots?") ? json({ bots: [listed], groups: [] }) : json(answers[path.replace(/\?since=[^&]*$/, "")] ?? {}));
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await settle();
  stream().send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

describe("live frames the store does not keep", () => {
  it("come from the app's one stream", () => {
    expect(seen.bots.map((candidate) => candidate.id)).toEqual(["bot"]);
    expect(FixtureEventSource.opened.map((source) => source.url)).toEqual(["/api/events?screens=off&window=1&frames=thread&changes=any&runs=active&replay=merged"]);
  });

  it("hand a screen frame to its listener without touching app state", async () => {
    const heard: ServerFrame[] = [];
    const stop = listenLiveFrames({ onFrame: (frame) => heard.push(frame) });
    const before = seen;
    const rendered = renders;
    await send({ kind: "screen", botId: "bot", threadId: "thread", png: "AAAA", mime: "image/jpeg" });
    stop();
    expect(heard).toEqual([{ kind: "screen", botId: "bot", threadId: "thread", png: "AAAA", mime: "image/jpeg" }]);
    expect(renders).toBe(rendered);
    expect(seen).toBe(before);
    expect("screens" in seen).toBe(false);
  });

  it("clear a computer's setting-up state with the first screen frame", async () => {
    await send({ kind: "computer", botId: "bot", state: "provisioning" });
    expect(seen.computerStarts.bot).toEqual({ state: "provisioning" });
    const mascot = seen.mascotMotion;
    await send({ kind: "screen", botId: "bot", threadId: "thread", png: "BBBB" });
    expect(seen.computerStarts.bot).toBeUndefined();
    expect(seen.mascotMotion).toBe(mascot);
    const before = seen;
    await send({ kind: "screen", botId: "bot", threadId: "thread", png: "CCCC" });
    expect(seen).toBe(before);
  });

  it("keep a cloud computer's start or wake until its first frame, or until the turn ends", async () => {
    await send({ kind: "computer", botId: "bot", state: "waking", place: "cloud" });
    expect(seen.computerStarts.bot).toEqual({ state: "waking", place: "cloud" });
    await send({ kind: "screen", botId: "bot", threadId: "thread", png: "DDDD" });
    expect(seen.computerStarts.bot).toBeUndefined();
    await send({ kind: "bot", bot: { ...bot, busy: true } } as ServerFrame);
    await send({ kind: "computer", botId: "bot", state: "provisioning", place: "cloud" });
    expect(seen.computerStarts.bot).toEqual({ state: "provisioning", place: "cloud" });
    await send({ kind: "bot", bot: { ...bot, busy: false } } as ServerFrame);
    expect(seen.computerStarts.bot).toBeUndefined();
  });

  it("hand runtime events to listeners as they arrive", async () => {
    const heard: ServerFrame[] = [];
    const stop = listenLiveFrames({ onFrame: (frame) => heard.push(frame) });
    const event: RuntimeEvent = { type: "item.started", eventId: "e1", provider: "codex", threadId: "thread", createdAt: "2026-10-04T00:00:00.000Z", itemId: "i1", itemType: "tool", title: "ls" };
    await send({ kind: "runtime", event });
    stop();
    expect(heard).toEqual([{ kind: "runtime", event }]);
  });

  // Ahead of the stream that missed frames below: that one reads the list again, and what it reads is whole.
  it("a run the list left out: deleted only when the server says so, and opening one that is gone says so on its bot", async () => {
    const threadCounts = { open: 1, settled: 0, archived: 0, runs: 2, settledMore: 0 };
    const run = { threadId: "run", title: "Morning check", createdAt: 2, approvalMode: "ask", routineRunId: "r1", busy: true };
    const threads = () => seen.bots[0]!.tasks!.map((task) => task.threadId);
    await send({ kind: "bot", bot: { ...bot, tasks: [run] }, tasksPartial: true } as unknown as ServerFrame);
    await send({ kind: "bot", bot: { ...bot, threadCounts } } as unknown as ServerFrame);
    expect(threads()).toEqual(["thread", "run"]);
    expect(seen.bots[0]!.tasks![1]!.busy).toBe(false);
    await send({ kind: "thread.deleted", botId: "bot", threadIds: ["run"] });
    expect(threads()).toEqual(["thread"]);

    gone.add("/api/bots/bot/tasks/older-run");
    act.dispatch({ type: "switchTask", botId: "bot", threadId: "older-run" });
    await settle();
    expect(seen.notice).toMatchObject({ kind: "thread-gone", botName: "Fixture" });
    expect(seen.bots[0]!.threadId).toBe("thread");
    await send({ kind: "bot", bot } as ServerFrame);
  });

  it("an open run a list left out is asked for again, after a frame and after the list is read again, and one that is gone closes", async () => {
    const threadCounts = { open: 1, settled: 0, archived: 0, runs: 1, settledMore: 0 }, cut = { ...bot, threadCounts };
    const run = { threadId: "open-run", title: "Before", createdAt: 2, approvalMode: "ask", routineRunId: "r1", openedBy: { botId: "chief" } };
    const open = () => ({ on: seen.bots[0]!.threadId, title: seen.bots[0]!.tasks!.find((task) => task.threadId === "open-run")?.title });
    act.dispatch({ type: "taskSwitched", bot: { ...bot, threadId: "open-run", tasks: [...bot.tasks!, run], messages: [] } } as never);
    await settle();
    expect(open()).toEqual({ on: "open-run", title: "Before" });
    answers["/api/bots/bot/threads/open-run"] = { thread: { ...run, title: "After a frame" } };
    await send({ kind: "bot", bot: cut } as unknown as ServerFrame);
    expect(open()).toEqual({ on: "open-run", title: "After a frame" });

    listed = cut;
    answers["/api/bots/bot/threads/open-run"] = { thread: { ...run, title: "After a list" } };
    stream().send({ kind: "hello", resumed: false, cursor: "run:50" });
    await settle();
    expect(open()).toEqual({ on: "open-run", title: "After a list" });

    gone.add("/api/bots/bot/threads/open-run");
    answers["/api/bots/bot?messages=0"] = { bot };
    answers["/api/threads/thread/messages?limit=80"] = { messages: [], hasMore: false };
    stream().send({ kind: "hello", resumed: false, cursor: "run:60" });
    await settle();
    expect(open()).toEqual({ on: "thread", title: undefined });
    await vi.waitFor(() => expect(seen.bots[0]!.awaitingThreadSnapshot).toBe(false), { timeout: 5_000 });
    listed = bot;
    await send({ kind: "bot", bot } as ServerFrame);
  });

  it("tell listeners when the stream could not replay what it missed", async () => {
    const missed = vi.fn();
    const stop = listenLiveFrames({ onFrame: () => {}, onMissedFrames: missed });
    stream().send({ kind: "hello", resumed: false, cursor: "run:99" });
    await settle();
    stop();
    expect(missed).toHaveBeenCalledTimes(1);
    expect(FixtureEventSource.opened).toHaveLength(1);
  });

  it("hand a live.call frame's call to spoken reply speech", async () => {
    // Loaded after the globals are stubbed, like the store above: it pulls in the tts speaker.
    const { spokenReplyStream } = await import("@/lib/spoken-reply-stream");
    const onLiveCall = vi.spyOn(spokenReplyStream, "onLiveCall");
    const call = { callId: "c1", botId: "bot", threadId: "thread", client: "desktop", voice: "vo", startedAt: 1, status: "live" } as LiveCallState;
    await send({ kind: "live.call", botId: "bot", threadId: "thread", call });
    expect(onLiveCall).lastCalledWith(call);
    await send({ kind: "live.call", botId: "bot", threadId: "thread", call: null });
    expect(onLiveCall).lastCalledWith(null);
    await send({ kind: "live.call", botId: "bot", threadId: "thread" } as ServerFrame);
    expect(onLiveCall).toHaveBeenCalledTimes(2);
    onLiveCall.mockRestore();
  });

  it("hand reply text to spoken reply speech, naming the bot only when it speaks its replies", async () => {
    const { spokenReplyStream } = await import("@/lib/spoken-reply-stream");
    const onRuntimeEvent = vi.spyOn(spokenReplyStream, "onRuntimeEvent").mockImplementation(() => {});
    const completeBotText = vi.spyOn(spokenReplyStream, "completeBotText").mockImplementation(() => {});
    const delta: RuntimeEvent = { type: "content.delta", eventId: "d1", provider: "codex", threadId: "thread", turnId: "t1", createdAt: "2026-10-04T00:00:00.000Z", streamKind: "assistant_text", delta: "Hello there. " };
    await send({ kind: "runtime", event: delta });
    expect(onRuntimeEvent).lastCalledWith(delta, null);
    await send({ kind: "bot", bot: { ...bot, speakReplies: true, voice: "vo" } } as ServerFrame);
    await send({ kind: "runtime", event: delta });
    expect(onRuntimeEvent).lastCalledWith(delta, { botId: "bot", voiceId: "vo" });
    await send({ kind: "message", threadId: "thread", message: { id: "m1", at: 1, role: "bot", kind: "text", text: "Hello there.", turnId: "t1" } } as ServerFrame);
    expect(completeBotText).lastCalledWith("thread", "t1", "Hello there.", { botId: "bot", voiceId: "vo" }, "m1");
    await send({ kind: "bot", bot } as ServerFrame);
    onRuntimeEvent.mockRestore();
    completeBotText.mockRestore();
  });

  // Another device deleted the open conversation while the bot's own open one was another: the frame has no messages.
  it("read the messages of the conversation the open chat moves to when its own was deleted elsewhere", async () => {
    await send({ kind: "bot", bot: { ...bot, threadId: "kept", tasks: [{ ...bot.tasks![0]!, threadId: "kept" }] } } as ServerFrame);
    expect(seen.bots[0]).toMatchObject({ threadId: "kept", messages: [], awaitingThreadSnapshot: true });
    answers["/api/threads/kept/messages?limit=80"] = { messages: [{ id: "m", at: 1, role: "bot", kind: "text", text: "Hi", parentId: null }], hasMore: false, activeLeafId: "m" };
    await vi.waitFor(() => expect(seen.bots[0]!.messages.map((message) => message.id)).toEqual(["m"]), { timeout: 5_000 });
    expect(seen.bots[0]!.awaitingThreadSnapshot).toBe(false);
    await send({ kind: "bot", bot: { ...bot, messages: [] } } as unknown as ServerFrame);
    expect(seen.bots[0]!.threadId).toBe("thread");
  });
});
