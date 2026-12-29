import { expect, it } from "vitest";
import type { BotFrameForm } from "./bot-frames.ts";
import { createSentRows } from "./sent-rows.ts";
import type { ReplayFrame } from "./sse-replay.ts";

const body = (payload: Record<string, unknown>) => ({ payload, json: "", clientJson: "" });
let seq = 0;
/** A change of a bot as every stream's event holds it: `named` are the conversations it says changed, null when it goes whole to all. */
const change = (named: string[] | null): ReplayFrame => {
  const bot = { id: "scout", tasks: named?.map((threadId) => ({ threadId })) };
  return { seq: ++seq, kind: "bot", ...body({ kind: "bot", bot }), ...(named ? { whole: body({ kind: "bot" }), oneThread: false } : {}) };
};
const view = (rows: Record<string, string>, own: object = {}) => ({ kind: "bot", asOf: "s:1", bot: { id: "scout", ...own, tasks: Object.entries(rows).map(([threadId, title]) => ({ threadId, title })) } });
const setup = (frames: BotFrameForm = "any") => {
  const sent = createSentRows(), stream = { frames };
  const send = (shown: Record<string, unknown>, frame = change([])) => sent.trim(stream, frame, shown) as ReturnType<typeof view> | null;
  return { sent, stream, send, carried: (shown: Record<string, unknown>, frame?: ReplayFrame) => send(shown, frame)?.bot.tasks.map((task) => task.threadId) ?? "whole" };
};

it("sends a bot whole once, then only the conversations that changed", () => {
  const { send, carried } = setup();
  expect(carried(view({ a: "A", b: "B" })), "the first on this stream").toBe("whole");
  expect(carried(view({ a: "A", b: "B" }))).toEqual([]);
  expect(carried(view({ c: "C", a: "A", b: "B2" }))).toEqual(["c", "b"]);
  expect(send(view({ c: "C", a: "A", b: "B2" }, { status: "busy" })), "the bot's own fields always go").toEqual({ ...view({}, { status: "busy" }), tasksPartial: true });
});

it("sends a conversation the event names though it was sent like that, and never one that person does not see", () => {
  const { carried } = setup();
  carried(view({ a: "A", b: "B" }));
  expect(carried(view({ a: "A", b: "B" }), change(["b", "someone-elses"]))).toEqual(["b"]);
});

it("sends the bot whole when a conversation goes, moves or appears further down, when runs are left out anew, and when every stream gets it whole", () => {
  const { carried } = setup();
  carried(view({ a: "A", b: "B" }));
  expect(carried(view({ a: "A" }))).toBe("whole");
  expect(carried(view({ a: "A" }))).toEqual([]);
  expect(carried(view({ a: "A", b: "B" }))).toBe("whole");
  expect(carried(view({ b: "B", a: "A" }))).toBe("whole");
  expect(carried(view({ a: "A" }))).toBe("whole");
  expect(carried(view({ a: "A" }, { threadCounts: { left: 1 } }))).toBe("whole");
  expect(carried(view({ a: "A2" }, { threadCounts: { left: 1 } }), change(null))).toBe("whole");
  expect(carried(view({ a: "A2" }, { threadCounts: { left: 1 } }))).toEqual([]);
});

it("sends a bot whole again after it was taken away", () => {
  const { send, carried } = setup();
  carried(view({ a: "A" }));
  expect(send({ kind: "bot.deleted", botId: "scout" })).toBeNull();
  expect(carried(view({ a: "A" }))).toBe("whole");
});

it("keeps each stream apart, and leaves those that did not ask for it as they are", () => {
  const { sent, carried } = setup();
  carried(view({ a: "A" }));
  expect(sent.trim({ frames: "any" }, change([]), view({ a: "A" }))).toBeNull();
  for (const form of ["whole", "thread"] as const) {
    const other = setup(form);
    other.carried(view({ a: "A" }));
    expect(other.carried(view({ a: "A" })), form).toBe("whole");
  }
});
