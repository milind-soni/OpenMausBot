import { describe, expect, it } from "vitest";

import { createBotFrames, takesThreadsAlone, WHOLE_KEPT_THREADS, type BotFrameForm } from "./bot-frames.ts";
import { REPLAY_LONG_GAP_MAX_MS } from "./sse-replay.ts";

interface Bot { id: string; mainThreadId?: string; tasks?: Array<{ threadId: string; title: string; routineRunId?: string }> }

/** `open`: what each stream that is open takes. */
function rig(...open: BotFrameForm[]) {
  /** One entry per number the stream hands out. `whole`: absent when every stream gets `payload`. */
  const sent: Array<{ payload: Record<string, unknown>; whole?: Record<string, unknown> | null; oneThread?: boolean }> = [];
  const wired: Array<string[] | undefined> = [];
  const state = { open, seq: 0, at: 0 };
  const frames = createBotFrames<Bot>({
    broadcast: (payload, options) => { state.seq += 1; sent.push({ payload, ...options }); },
    wire: (bot, onlyThreadIds) => {
      wired.push(onlyThreadIds && [...onlyThreadIds]);
      return { id: bot.id, name: "Maus", ...(bot.mainThreadId ? { mainThreadId: bot.mainThreadId } : {}), tasks: (bot.tasks ?? []).filter((task) => onlyThreadIds === undefined || onlyThreadIds.has(task.threadId)) };
    },
    wholeListeners: (oneThread) => state.open.some((form) => !takesThreadsAlone(form, oneThread)),
    lastSeq: () => state.seq,
    now: () => state.at,
  });
  return { frames, sent, wired, state };
}

const bot: Bot = { id: "b1", tasks: [{ threadId: "t1", title: "One" }, { threadId: "t2", title: "Two" }, { threadId: "t3", title: "Three" }] };
const large: Bot = { id: "b2", tasks: Array.from({ length: WHOLE_KEPT_THREADS + 1 }, (_, n) => ({ threadId: `t${n}`, title: "One" })) };

describe("bot frames", () => {
  it("sends one thread's change as the bot with that thread alone, and builds no whole bot when nobody takes one", () => {
    const { frames, sent, wired } = rig("thread", "any");
    frames.send(bot, "t2");
    expect(sent).toEqual([{ whole: null, oneThread: true, payload: { kind: "bot", tasksPartial: true, bot: { id: "b1", name: "Maus", tasks: [{ threadId: "t2", title: "Two" }] } } }]);
    expect(wired).toEqual([["t2"]]);
  });

  it("also sends the whole bot, unmarked, while a stream that takes only whole frames is open", () => {
    const { frames, sent } = rig("any", "whole");
    frames.send(bot, "t2", { messages: [] });
    expect(sent, "both under one number").toHaveLength(1);
    expect(sent[0]!.payload).toMatchObject({ tasksPartial: true, bot: { messages: [] } });
    expect(sent[0]!.whole).toEqual({ kind: "bot", bot: { id: "b1", name: "Maus", tasks: bot.tasks, messages: [] } });
  });

  it("sends any other change than one thread's as its threads alone only to a stream that asks for that, and to the others whole", () => {
    const { frames, sent, state } = rig("any");
    const last = (changed: string | string[]) => { frames.send(large, changed); return sent.at(-1)!; };
    for (const changed of [[], ["t1"], ["t1", "t2"]]) expect(last(changed)).toMatchObject({ payload: { tasksPartial: true }, whole: null, oneThread: false });
    state.open = ["any", "thread"];
    for (const changed of [[], ["t1"], ["t1", "t2"]]) expect(last(changed)).toMatchObject({ payload: { tasksPartial: true }, whole: { bot: { tasks: large.tasks } }, oneThread: false });
    expect(last("t1")).toMatchObject({ payload: { tasksPartial: true }, whole: null, oneThread: true });
    const alone = (oneThread: boolean) => (["whole", "thread", "any"] as const).filter((form) => takesThreadsAlone(form, oneThread));
    expect([alone(true), alone(false)]).toEqual([["thread", "any"], ["any"]]);
  });

  it("sends the whole bot to every stream when the change names no thread, or one the bot does not have", () => {
    const { frames, sent } = rig("any");
    frames.send(bot);
    frames.send(bot, "gone");
    frames.send({ id: "b2" }, "t1");
    expect(sent.map((frame) => frame.whole)).toEqual([undefined, undefined, undefined]);
    expect(sent.every((frame) => !("tasksPartial" in frame.payload))).toBe(true);
    expect((sent[0]!.payload.bot as Bot).tasks).toHaveLength(3);
  });

  it("sends a change to the bot itself with no thread at all, and one to several threads with those", () => {
    const { frames, sent } = rig("any");
    frames.send(bot, []);
    frames.send(bot, ["t3", "t1"]);
    expect(sent.map((frame) => frame.payload)).toEqual([
      { kind: "bot", tasksPartial: true, bot: { id: "b1", name: "Maus", tasks: [] } },
      { kind: "bot", tasksPartial: true, bot: { id: "b1", name: "Maus", tasks: [bot.tasks![0], bot.tasks![2]] } },
    ]);
  });

  it("sends the whole bot when one of several threads is gone", () => {
    const { frames, sent } = rig("any");
    frames.send(bot, ["t1", "gone"]);
    expect(sent).toEqual([{ payload: { kind: "bot", bot: { id: "b1", name: "Maus", tasks: bot.tasks } } }]);
  });

  it("sends the whole bot when a change names more automation runs than the bot has ordinary conversations", () => {
    const { frames, sent } = rig("any");
    /** Whether a change to the newest `changed` runs goes out as those alone. */
    const partial = (ordinary: number, runs: number, changed: number) => {
      const tasks = [...Array.from({ length: ordinary }, (_, n) => ({ threadId: `t${n}`, title: "Talk" })),
        ...Array.from({ length: runs }, (_, n) => ({ threadId: `r${n}`, title: "Check", routineRunId: `run${n}` }))];
      frames.send({ id: "b1", tasks }, tasks.slice(-changed).map((task) => task.threadId));
      const { payload } = sent.at(-1)!;
      expect((payload.bot as Bot).tasks).toHaveLength(payload.tasksPartial ? changed : tasks.length);
      return payload.tasksPartial === true;
    };
    expect(partial(3, 3_000, 3_000)).toBe(false);
    expect(partial(3, 3_000, WHOLE_KEPT_THREADS + 1)).toBe(false);
    expect(partial(3, 3_000, WHOLE_KEPT_THREADS), "a change to a few is never worth the whole bot").toBe(true);
    expect(partial(400, 3_000, 400), "nor one the whole bot would not be smaller for").toBe(true);
  });

  it("carries the main thread and the one before it when it moved, since each shows under another title", () => {
    const { frames, sent } = rig("any");
    const carried = () => (sent.at(-1)!.payload.bot as Bot).tasks!.map((task) => task.threadId);
    frames.send({ ...bot, mainThreadId: "t1" });
    frames.send({ ...bot, mainThreadId: "t1" }, []);
    expect(carried()).toEqual([]);
    frames.send({ ...bot, mainThreadId: "t3" }, "t2");
    expect(carried()).toEqual(["t1", "t2", "t3"]);
    frames.send({ ...bot, mainThreadId: "t3" }, "t2");
    expect(carried()).toEqual(["t2"]);
  });

  it("keeps a small bot's whole frame for a stream that comes back, and builds none for a large bot nobody takes whole", () => {
    const { frames, sent, state } = rig("any");
    frames.send(bot, ["t1"]);
    expect(sent.map((frame) => frame.whole)).toEqual([{ kind: "bot", bot: { id: "b1", name: "Maus", tasks: bot.tasks } }]);
    expect([frames.resumable(0, "whole"), frames.resumable(0, "thread")]).toEqual([true, true]);
    frames.send(large, ["t1"]);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.whole).toBeNull();
    expect([frames.resumable(state.seq - 1, "whole"), frames.resumable(state.seq - 1, "thread"), frames.resumable(0, "any")]).toEqual([false, false, true]);
    expect([frames.resumable(state.seq, "whole"), frames.resumable(state.seq, "thread")]).toEqual([true, true]);
  });

  it("keeps a large bot's whole frame a while for a stream that has just closed, but for the changes it takes alone or few resume across", () => {
    const { frames, sent, state } = rig("any");
    const kept = () => [[], ["t1", "t2"], "t1"].map((changed) => { frames.send(large, changed); return sent.at(-1)!.whole !== null; });
    frames.closed("any");
    expect(kept()).toEqual([false, false, false]);
    for (const form of ["thread", "whole"] as const) {
      frames.closed(form);
      const from = state.seq;
      expect(kept(), form).toEqual([true, true, false]);
      expect([frames.resumable(from, "thread"), frames.resumable(from, "whole")]).toEqual([true, false]);
      state.at += REPLAY_LONG_GAP_MAX_MS;
      expect(kept(), `long after ${form}`).toEqual([false, false, false]);
      expect(frames.resumable(from, "thread")).toBe(false);
    }
  });

  it("does not let a stream that takes whole bots resume across one that was never built", () => {
    const { frames, state } = rig("whole");
    frames.send(bot, "t1");
    expect(frames.resumable(0, "whole")).toBe(true);
    state.open = ["thread"];
    frames.send(bot, "t1");
    const skippedAt = state.seq;
    expect(frames.resumable(skippedAt - 1, "whole")).toBe(false);
    expect(frames.resumable(skippedAt, "whole")).toBe(true);
    expect([frames.resumable(0, "thread"), frames.resumable(0, "any")]).toEqual([true, true]);
  });
});
