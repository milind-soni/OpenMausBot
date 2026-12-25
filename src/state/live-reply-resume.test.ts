import { afterEach, expect, it } from "vitest";

import type { RuntimeEvent } from "../../shared/runtime-events";
import type { StreamCursor } from "../../server/host/event-stream-cursor.ts";
import { numberedJson, ReplayBuffer } from "../../server/host/sse-replay.ts";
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
