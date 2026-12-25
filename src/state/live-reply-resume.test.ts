import { afterEach, expect, it } from "vitest";

import type { RuntimeEvent } from "../../shared/runtime-events";
import type { StreamCursor } from "../../server/host/event-stream-cursor.ts";
import { numberedJson, ReplayBuffer } from "../../server/host/sse-replay.ts";
import { SpokenReplyStream, type ReplySpeechSink } from "@/lib/spoken-reply-stream";
import { liveReplies, noteLiveReplyEvent, resetLiveReplies } from "./live-reply";

afterEach(() => resetLiveReplies());

it.each([0, 1, 2, 3, 4, 5])("draws five replies whole after a long drop whose replay is cut after %i frames and resumed", (cut) => {
  const buffer = new ReplayBuffer();
  const written: Record<string, string> = { a: "", b: "", c: "", d: "", e: "" };
  const threads = Object.keys(written);
  let seq = 0;
  const broadcast = (event: Partial<RuntimeEvent>) => {
    const payload = { kind: "runtime", event: { eventId: `e${++seq}`, provider: "claudeAgent", createdAt: "2026-12-25T00:00:00.000Z", ...event } };
    const json = numberedJson(payload, seq);
    buffer.push({ seq, kind: "runtime", json, clientJson: json, payload });
  };
  const stream = (count: number) => {
    for (let at = 0; at < count; at++) {
      const threadId = threads[at % threads.length]!, delta = `${seq} `;
      written[threadId] += delta;
      broadcast({ type: "content.delta", streamKind: "assistant_text", threadId, itemId: `item-${threadId}`, delta } as Partial<RuntimeEvent>);
    }
  };
  const read = (from: StreamCursor, frames = Infinity) => {
    let at = from;
    for (const send of buffer.resume(from, seq, true, (frame) => frame.json)!.slice(0, frames)) {
      noteLiveReplyEvent(JSON.parse(send.json).event);
      at = send.at;
    }
    return at;
  };

  for (const threadId of threads) broadcast({ type: "turn.started", threadId });
  stream(50);
  const beforeDrop = read({ seq: 0 });
  stream(2_000);
  const midReplay = read(beforeDrop, cut);
  stream(20);
  read(midReplay);
  for (const threadId of threads) expect(liveReplies(threadId).map((item) => item.text === written[threadId])).toEqual([true]);
});

it("lets the spoken reply that began last during a drop be heard, as it is without one", () => {
  const buffer = new ReplayBuffer();
  const live: RuntimeEvent[] = [];
  const broadcast = (event: Partial<RuntimeEvent>) => {
    const seq = live.length + 1;
    const payload = { kind: "runtime", event: { eventId: `e${seq}`, provider: "claudeAgent", createdAt: "2026-12-25T00:00:00.000Z", ...event } };
    const json = numberedJson(payload, seq);
    live.push(payload.event as RuntimeEvent);
    buffer.push({ seq, kind: "runtime", json, clientJson: json, payload });
  };
  const words = (threadId: string, delta: string) =>
    broadcast({ type: "content.delta", streamKind: "assistant_text", threadId, turnId: `turn-${threadId}`, itemId: `item-${threadId}`, delta } as Partial<RuntimeEvent>);
  for (const threadId of ["a", "b"]) broadcast({ type: "turn.started", threadId, turnId: `turn-${threadId}` });
  words("a", "First. ");
  words("b", "Second. ");
  words("a", "More of the first. ");

  const heard = (events: RuntimeEvent[]) => {
    let speaking = "";
    const sink: ReplySpeechSink = {
      begin({ botId }) {
        speaking = botId!;
        return { push() {}, end: async () => {}, prepare: async () => [], identify() {}, cancel() {}, fail() {} };
      },
    };
    const speech = new SpokenReplyStream(sink);
    for (const event of events) speech.onRuntimeEvent(event, { botId: event.threadId });
    return speaking;
  };
  expect(heard(live)).toBe("b");
  expect(heard(buffer.resume({ seq: 0 }, live.length, true, (frame) => frame.json)!.map(({ json }) => JSON.parse(json).event))).toBe("b");
});
