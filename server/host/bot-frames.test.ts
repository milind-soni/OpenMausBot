import { describe, expect, it } from "vitest";

import { createBotFrames, takesFrame, WHOLE_KEPT_THREADS, type BotFrameForm } from "./bot-frames.ts";

interface Bot { id: string; mainThreadId?: string; tasks?: Array<{ threadId: string; title: string }> }

function rig(wholeListeners: boolean) {
  const sent: Array<{ payload: Record<string, unknown>; frames?: BotFrameForm }> = [];
  const wired: Array<string[] | undefined> = [];
  const state = { wholeListeners, seq: 0 };
  const frames = createBotFrames<Bot>({
    broadcast: (payload, options) => { state.seq += 1; sent.push({ payload, ...(options ? { frames: options.frames } : {}) }); },
    wire: (bot, onlyThreadIds) => {
      wired.push(onlyThreadIds && [...onlyThreadIds]);
      return { id: bot.id, name: "Maus", ...(bot.mainThreadId ? { mainThreadId: bot.mainThreadId } : {}), tasks: (bot.tasks ?? []).filter((task) => onlyThreadIds === undefined || onlyThreadIds.has(task.threadId)) };
    },
    wholeListeners: () => state.wholeListeners,
    lastSeq: () => state.seq,
  });
  return { frames, sent, wired, state };
}

const bot: Bot = { id: "b1", tasks: [{ threadId: "t1", title: "One" }, { threadId: "t2", title: "Two" }, { threadId: "t3", title: "Three" }] };

describe("bot frames", () => {
  it("sends one thread's change as the bot with that thread alone, and builds no whole bot when nobody takes one", () => {
    const { frames, sent, wired } = rig(false);
    frames.send(bot, "t2");
    expect(sent).toEqual([{ frames: "thread", payload: { kind: "bot", tasksPartial: true, bot: { id: "b1", name: "Maus", tasks: [{ threadId: "t2", title: "Two" }] } } }]);
    expect(wired).toEqual([["t2"]]);
  });

  it("also sends the whole bot, unmarked, while a stream that takes only whole frames is open", () => {
    const { frames, sent } = rig(true);
    frames.send(bot, "t2", { messages: [] });
    expect(sent.map((frame) => frame.frames)).toEqual(["thread", "whole"]);
    expect(sent[0]!.payload).toMatchObject({ tasksPartial: true, bot: { messages: [] } });
    expect(sent[1]!.payload).toEqual({ kind: "bot", bot: { id: "b1", name: "Maus", tasks: bot.tasks, messages: [] } });
  });

  it("sends the whole bot to every stream when the change names no thread, or one the bot does not have", () => {
    const { frames, sent } = rig(false);
    frames.send(bot);
    frames.send(bot, "gone");
    frames.send({ id: "b2" }, "t1");
    expect(sent.map((frame) => frame.frames)).toEqual([undefined, undefined, undefined]);
    expect(sent.every((frame) => !("tasksPartial" in frame.payload))).toBe(true);
    expect((sent[0]!.payload.bot as Bot).tasks).toHaveLength(3);
  });

  it("sends a change to the bot itself with no thread at all, and one to several threads with those", () => {
    const { frames, sent } = rig(false);
    frames.send(bot, []);
    frames.send(bot, ["t3", "t1"]);
    const partial = sent.filter((frame) => frame.frames === "thread").map((frame) => frame.payload);
    expect(partial).toEqual([
      { kind: "bot", tasksPartial: true, bot: { id: "b1", name: "Maus", tasks: [] } },
      { kind: "bot", tasksPartial: true, bot: { id: "b1", name: "Maus", tasks: [bot.tasks![0], bot.tasks![2]] } },
    ]);
  });

  it("sends the whole bot when one of several threads is gone", () => {
    const { frames, sent } = rig(false);
    frames.send(bot, ["t1", "gone"]);
    expect(sent).toEqual([{ payload: { kind: "bot", bot: { id: "b1", name: "Maus", tasks: bot.tasks } } }]);
  });

  it("carries the main thread and the one before it when it moved, since each shows under another title", () => {
    const { frames, sent } = rig(false);
    const carried = () => (sent.filter((frame) => frame.frames !== "whole").at(-1)!.payload.bot as Bot).tasks!.map((task) => task.threadId);
    frames.send({ ...bot, mainThreadId: "t1" });
    frames.send({ ...bot, mainThreadId: "t1" }, []);
    expect(carried()).toEqual([]);
    frames.send({ ...bot, mainThreadId: "t3" }, "t2");
    expect(carried()).toEqual(["t1", "t2", "t3"]);
    frames.send({ ...bot, mainThreadId: "t3" }, "t2");
    expect(carried()).toEqual(["t2"]);
  });

  it("keeps a small bot's whole frame for a stream that comes back, and builds none for a large bot nobody takes whole", () => {
    const { frames, sent, state } = rig(false);
    frames.send(bot, ["t1"]);
    expect(sent.map((frame) => frame.frames)).toEqual(["thread", "whole"]);
    expect(frames.resumable(0, false)).toBe(true);
    const large: Bot = { id: "b2", tasks: Array.from({ length: WHOLE_KEPT_THREADS + 1 }, (_, n) => ({ threadId: `t${n}`, title: "One" })) };
    frames.send(large, ["t1"]);
    expect(sent.map((frame) => frame.frames)).toEqual(["thread", "whole", "thread"]);
    expect(frames.resumable(state.seq - 1, false)).toBe(false);
    state.wholeListeners = true;
    frames.send(large, ["t1"]);
    expect(sent.at(-1)).toMatchObject({ frames: "whole", payload: { bot: { tasks: large.tasks } } });
  });

  it("gives each stream exactly one form of a thread's change", () => {
    for (const form of ["thread", "whole"] as const) {
      expect(takesFrame(true, form)).toBe(form === "thread");
      expect(takesFrame(false, form)).toBe(form === "whole");
    }
    expect(takesFrame(true, undefined)).toBe(true);
    expect(takesFrame(false, undefined)).toBe(true);
  });

  it("does not let a whole-frame stream resume across a whole frame that was never built", () => {
    const { frames, state } = rig(true);
    frames.send(bot, "t1");
    expect(frames.resumable(0, false)).toBe(true);
    state.wholeListeners = false;
    frames.send(bot, "t1");
    const skippedAt = state.seq;
    expect(frames.resumable(skippedAt - 1, false)).toBe(false);
    expect(frames.resumable(skippedAt, false)).toBe(true);
    expect(frames.resumable(0, true)).toBe(true);
  });
});
