import { describe, expect, it, vi } from "vitest";

import type { StreamCursor } from "./event-stream-cursor.ts";
import { numberedJson, REPLAY_LONG_GAP_MAX_BYTES, REPLAY_LONG_GAP_MAX_MS, REPLAY_MAX_CHARS, REPLAY_MAX_FRAMES, REPLAY_SHORT_GAP, ReplayBuffer, type ReplayFrame } from "./sse-replay.ts";

const frame = (seq: number, chars = 10, kind = "message"): ReplayFrame => {
  const text = `${seq}:`.padEnd(chars, "x");
  return { seq, kind, json: text, clientJson: text, payload: { kind } };
};
const seqs = (buffer: ReplayBuffer) => [...buffer].map((entry) => entry.seq);
/** What a stream resuming after `since` is sent: a slot with no frame is skipped. */
const replayed = (buffer: ReplayBuffer, since: number) =>
  [...buffer].filter((entry) => entry.seq > since && (entry.json !== null || entry.clientJson !== null || entry.payload !== null)).map((entry) => entry.seq);

describe("ReplayBuffer", () => {
  it("keeps the newest frames up to its count", () => {
    const buffer = new ReplayBuffer(3, 1_000_000);
    for (let seq = 1; seq <= 5; seq++) buffer.push(frame(seq));
    expect(seqs(buffer)).toEqual([3, 4, 5]);
  });

  it("drops the oldest frames once they hold more than its size, payloads counted", () => {
    const buffer = new ReplayBuffer(500, 1_000);
    for (let seq = 1; seq <= 10; seq++) buffer.push(frame(seq, 200));
    expect(seqs(buffer)).toEqual([9, 10]);
  });

  it("counts a member frame that differs from the admin frame", () => {
    const buffer = new ReplayBuffer(500, 1_000);
    for (let seq = 1; seq <= 4; seq++) buffer.push({ ...frame(seq, 200), clientJson: "y".repeat(200) });
    expect(seqs(buffer)).toEqual([4]);
  });

  it("keeps a bot's two forms in one place, both counted in its size", () => {
    const both = (seq: number): ReplayFrame => ({ ...frame(seq), whole: { ...frame(seq, 200) } });
    const byCount = new ReplayBuffer(3, 1_000_000), bySize = new ReplayBuffer(500, 1_000);
    for (let seq = 1; seq <= 5; seq++) { byCount.push(both(seq)); bySize.push(both(seq)); }
    expect(seqs(byCount)).toEqual([3, 4, 5]);
    expect(seqs(bySize)).toEqual([4, 5]);
  });

  it("keeps the newest frame even when it alone is over the size", () => {
    const buffer = new ReplayBuffer(500, 1_000);
    buffer.push(frame(1));
    buffer.push(frame(2, 5_000));
    expect(seqs(buffer)).toEqual([2]);
    expect(buffer.covers(1, 2)).toBe(true);
    expect(buffer.covers(0, 2)).toBe(false);
  });

  it("covers a cursor only when no frame after it was dropped", () => {
    const empty = new ReplayBuffer();
    expect(empty.covers(4, 4)).toBe(true);
    expect(empty.covers(3, 4)).toBe(false);
    const buffer = new ReplayBuffer(2, 1_000_000);
    for (let seq = 1; seq <= 4; seq++) buffer.push(frame(seq));
    expect(buffer.covers(2, 4)).toBe(true);
    expect(buffer.covers(4, 4)).toBe(true);
    expect(buffer.covers(1, 4)).toBe(false);
  });

  it("keeps a screen frame's slot, never its picture", () => {
    const buffer = new ReplayBuffer(500, 1_000);
    buffer.push(frame(1, 400));
    for (let seq = 2; seq <= 50; seq++) buffer.push(frame(seq, 100, "screen"));
    expect(seqs(buffer)[0]).toBe(1);
    expect(replayed(buffer, 0)).toEqual([1]);
  });

  it("keeps a power frame's slot, never the frame: a stream resuming from before it gets the rest, with no gap", () => {
    const buffer = new ReplayBuffer();
    buffer.push(frame(1));
    buffer.push(frame(2, 10, "power"));
    buffer.push(frame(3));
    expect(replayed(buffer, 1)).toEqual([3]);
    expect(buffer.covers(1, 3)).toBe(true);
    expect(seqs(buffer)).toEqual([1, 2, 3]);
  });

  it("moves no kept frame when the oldest goes, however many it holds", () => {
    const buffer = new ReplayBuffer(1_000, 1_000_000);
    const moves = [vi.spyOn(Array.prototype, "shift"), vi.spyOn(Array.prototype, "splice"), vi.spyOn(Array.prototype, "slice")];
    try {
      for (let seq = 1; seq <= 3_500; seq++) buffer.push(frame(seq));
      expect(moves.map((move) => move.mock.calls.length)).toEqual([0, 0, 0]);
    } finally {
      for (const move of moves) move.mockRestore();
    }
    expect(seqs(buffer)).toEqual(Array.from({ length: 1_000 }, (_, at) => 2_501 + at));
  });

  it("holds no more than its size in characters when full of a reply's words, in any script", () => {
    for (const words of ["words ".repeat(40), "\u6587\u5b57".repeat(120)]) {
      const buffer = new ReplayBuffer();
      for (let seq = 1; seq <= REPLAY_MAX_FRAMES * 2; seq++) buffer.push(delta(seq, "a", words));
      const chars = [...buffer].reduce((sum, entry) => sum + entry.json!.length * 2, 0);
      expect(chars).toBeLessThanOrEqual(REPLAY_MAX_CHARS);
      expect(chars).toBeGreaterThan(REPLAY_MAX_CHARS * 0.9);
      expect(seqs(buffer).at(-1)).toBe(REPLAY_MAX_FRAMES * 2);
    }
  });
});

const event = (seq: number, payload: Record<string, unknown>, extra: Partial<ReplayFrame> = {}): ReplayFrame => {
  const json = numberedJson(payload, seq);
  return { seq, kind: String(payload.kind), json, clientJson: json, payload, ...extra };
};
const delta = (seq: number, item: string, text: string, extra: Partial<ReplayFrame> = {}, fields: Record<string, unknown> = {}) =>
  event(seq, { kind: "runtime", event: { eventId: `e${seq}`, provider: "claudeAgent", threadId: `thread-${item}`, createdAt: new Date(seq).toISOString(), turnId: `turn-${item}`, itemId: item, type: "content.delta", streamKind: "assistant_text", delta: text, ...fields } }, extra);
const sent = (frame: ReplayFrame) => frame.json;
const filled = (frames: ReplayFrame[]) => {
  const buffer = new ReplayBuffer();
  for (const one of frames) buffer.push(one);
  return buffer;
};
const replies = (count: number, items: string[], from = 1) => Array.from({ length: count }, (_, at) => delta(from + at, items[at % items.length]!, `${from + at} `));
const texts = (frames: { json: string }[]) => {
  const by: Record<string, string> = {};
  for (const { json } of frames) {
    const { event: one } = JSON.parse(json);
    if (one?.type === "content.delta") by[one.itemId] = (by[one.itemId] ?? "") + one.delta;
  }
  return by;
};
const whole = (frames: ReplayFrame[]) => texts(frames.map(({ json }) => ({ json: json! })));

describe("resuming a stream", () => {
  it("resumes after a gap longer than a short one, five replies written at once in one frame each", () => {
    const frames = replies(REPLAY_SHORT_GAP * 12, ["a", "b", "c", "d", "e"]);
    const missed = filled(frames).resume({ seq: 0 }, frames.length, true, sent)!;
    expect(missed).toHaveLength(5);
    expect(texts(missed)).toEqual(whole(frames));
    expect(missed.at(-1)!.at).toEqual({ seq: frames.length });
  });

  it("sends the texts written at once in the order they began, wherever the replay is cut", () => {
    const frames = [delta(1, "a", "1 "), delta(2, "b", "2 "), delta(3, "c", "3 "), delta(4, "b", "4 "), delta(5, "a", "5 ")], buffer = filled(frames);
    const began = (sends: { json: string }[]) => sends.map(({ json }) => JSON.parse(json).event.itemId).join("");
    const missed = buffer.resume({ seq: 0 }, 5, true, sent)!;
    expect(began(missed)).toBe("abc");
    expect(missed.map(({ at }) => at)).toEqual([{ seq: 0, run: { end: 5, upTo: 1 } }, { seq: 0, run: { end: 5, upTo: 2 } }, { seq: 5 }]);
    expect(began(buffer.resume(missed[0]!.at, 5, true, sent)!)).toBe("bc");
    expect(began(buffer.resume(missed[1]!.at, 5, true, sent)!)).toBe("c");
  });

  it("carries the last merged frame's event id, time and number", () => {
    const frames = replies(3, ["a"]);
    const [only, ...rest] = filled(frames).resume({ seq: 0 }, 3, true, sent)!;
    expect(rest).toEqual([]);
    expect(JSON.parse(only!.json)).toEqual({ ...JSON.parse(frames[2]!.json!), event: { ...JSON.parse(frames[2]!.json!).event, delta: "1 2 3 " } });
  });

  it("gives a stream that is not merged every frame as it was, under its own number, and no more than a short gap", () => {
    const frames = replies(REPLAY_SHORT_GAP + 1, ["a", "b"]), buffer = filled(frames), last = frames.length;
    expect(buffer.resume({ seq: 1 }, last, false, sent)).toEqual(frames.slice(1).map(({ kind, json, seq }) => ({ kind, json, at: { seq } })));
    expect(buffer.resume({ seq: 0 }, last, false, sent)).toBeNull();
    expect(buffer.resume({ seq: last - 9, run: { end: last, upTo: last - 1 } }, last, false, sent)).toBeNull();
  });

  it("merges nothing across another frame, another kind of words, another field, or a frame only some streams get", () => {
    const split: Array<[string, ReplayFrame]> = [
      ["message", event(2, { kind: "message", threadId: "elsewhere" })],
      ["tool", event(2, { kind: "runtime", event: { type: "item.started", threadId: "thread-a", eventId: "x" } })],
      ["one person's", delta(2, "a", "2 ", { person: "ada" })],
      ["one bot frame form's", delta(2, "a", "2 ", { whole: null })],
      ["admins'", delta(2, "a", "2 ", { clientJson: null })],
      ["reasoning", delta(2, "a", "2 ", {}, { streamKind: "reasoning_text" })],
      ["a next item", delta(2, "a", "2 ", {}, { itemId: "a2" })],
      ["another speaker", delta(2, "a", "2 ", {}, { botId: "bot-2" })],
      ["a field this server does not know", delta(2, "a", "2 ", {}, { later: 1 })],
    ];
    for (const [name, middle] of split) {
      const frames = [delta(1, "a", "1 "), middle, delta(3, "a", "3 ")];
      const missed = filled(frames).resume({ seq: 0 }, 3, true, sent)!;
      expect(missed.map(({ json }) => json), name).toEqual(frames.map(({ json }) => json));
    }
  });

  it("asks what the stream may have of every frame, so one person's or one form's frames stay theirs", () => {
    const frames = [delta(1, "a", "1 "), delta(2, "a", "2 ", { person: "ada" }), delta(3, "a", "3 ", { whole: null }), delta(4, "b", "4 "), delta(5, "a", "5 ")];
    const reader = (person: string | undefined, form: string) => (one: ReplayFrame) =>
      (one.person && one.person !== person) || (one.whole === null && form === "whole") || one.json!.includes("thread-b") ? null : one.json;
    expect(texts(filled(frames).resume({ seq: 0 }, 5, true, reader("ada", "thread"))!)).toEqual({ a: "1 2 3 5 " });
    expect(texts(filled(frames).resume({ seq: 0 }, 5, true, reader("bob", "whole"))!)).toEqual({ a: "1 5 " });
    expect(texts(filled(frames).resume({ seq: 0 }, 5, true, reader(undefined, "thread"))!)).toEqual({ a: "1 3 5 " });
  });

  it("sends nothing more of a conversation hidden from the stream while its replay was cut, and the rest whole", () => {
    const frames = replies(9, ["a", "b", "c"]), buffer = filled(frames);
    const [first] = buffer.resume({ seq: 0 }, 9, true, sent)!;
    const hidden = (one: ReplayFrame) => one.json!.includes("thread-b") ? null : one.json;
    const rest = buffer.resume(first!.at, 9, true, hidden)!;
    expect(texts([first!, ...rest])).toEqual({ a: "1 4 7 ", c: "3 6 9 " });
    expect(rest.at(-1)!.at).toEqual({ seq: 9 });
  });

  it("replays no live-only frame, and merges a reply's words around one", () => {
    const frames = [delta(1, "a", "1 "), event(2, { kind: "screen", png: "picture" }), delta(3, "a", "3 "), event(4, { kind: "power", state: "sleeping" })];
    const missed = filled(frames).resume({ seq: 0 }, 4, true, sent)!;
    expect(missed.map(({ kind, at }) => [kind, at])).toEqual([["runtime", { seq: 3 }]]);
    expect(texts(missed)).toEqual({ a: "1 3 " });
  });

  it("asks for a snapshot when a missed frame is gone, from inside a merged replay too", () => {
    const frames = replies(REPLAY_MAX_FRAMES + 10, ["a", "b"]);
    const last = frames.length, buffer = filled(frames);
    expect(buffer.resume({ seq: 9 }, last, true, sent)).toBeNull();
    expect(buffer.resume({ seq: 9, run: { end: 5_000, upTo: 4_999 } }, last, true, sent)).toBeNull();
    expect(texts(buffer.resume({ seq: 10 }, last, true, sent)!)).toEqual(whole(frames.slice(10)));
    expect(buffer.resume({ seq: last }, last, true, sent)).toEqual([]);
    expect(buffer.resume({ seq: last + 1 }, last, true, sent)).toBeNull();
    expect(buffer.resume({ seq: last - 2, run: { end: last + 1, upTo: last } }, last, true, sent)).toBeNull();
  });

  it("asks for a snapshot after a long gap that began too long ago, by the age of the first missed frame", () => {
    let now = 0;
    const buffer = new ReplayBuffer(REPLAY_SHORT_GAP + 20, REPLAY_MAX_CHARS, () => now);
    const frames = replies(REPLAY_SHORT_GAP + 30, ["a"]), last = frames.length;
    for (const one of frames) { now = one.seq; buffer.push(one); }
    const from = { seq: last - REPLAY_SHORT_GAP - 1 };
    now = from.seq + 1 + REPLAY_LONG_GAP_MAX_MS;
    expect(buffer.resume(from, last, true, sent)).toHaveLength(1);
    now += 1;
    expect(buffer.resume(from, last, true, sent)).toBeNull();
    expect(buffer.resume({ seq: from.seq + 1 }, last, true, sent)).toHaveLength(1);
  });

  it("asks for a snapshot when a long gap would replay more than its limit, never for a short one", () => {
    const big = "x".repeat(REPLAY_LONG_GAP_MAX_BYTES / 100);
    const frames = Array.from({ length: REPLAY_SHORT_GAP + 1 }, (_, at) => event(at + 1, { kind: "message", text: at < 101 ? big : "" }));
    const buffer = filled(frames), last = frames.length;
    expect(buffer.resume({ seq: 0 }, last, true, sent)).toBeNull();
    expect(buffer.resume({ seq: 1 }, last, true, sent)).toHaveLength(REPLAY_SHORT_GAP);
  });
});

/** A stream read by a client that appends what it gets and keeps its last cursor: a repeated or lost word shows. */
class Reader {
  readonly got: { json: string }[] = [];
  cursor: StreamCursor = { seq: 0 };
  connects = 0;

  private readonly merged: boolean;
  private readonly cursorOf: (json: string, at: StreamCursor) => StreamCursor;

  constructor(merged: boolean, cursorOf: (json: string, at: StreamCursor) => StreamCursor = (_json, at) => at) {
    this.merged = merged;
    this.cursorOf = cursorOf;
  }

  /** One connection cut after `frames` of its replay; whether it got it all. */
  connect(buffer: ReplayBuffer, lastSeq: number, frames: number): boolean {
    this.connects += 1;
    const missed = buffer.resume(this.cursor, lastSeq, this.merged, sent)!;
    expect(missed).not.toBeNull();
    for (const { json, at } of missed.slice(0, frames)) {
      this.got.push({ json });
      this.cursor = this.cursorOf(json, at);
    }
    return missed.length <= frames;
  }
}

describe("a stream cut in the middle of its replay", () => {
  const random = (seed: number) => () => (seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff;
  /** Several replies at once, with tools, messages and screens between, as a server broadcasts them. */
  const story = (seed: number, count: number) => {
    const next = random(seed);
    return Array.from({ length: count }, (_, at) => {
      const seq = at + 1, roll = next(), item = "abcd"[Math.floor(next() * 4)]!;
      if (roll < 0.03) return event(seq, { kind: "message", threadId: `thread-${item}` });
      if (roll < 0.08) return event(seq, { kind: "screen", png: "picture" });
      if (roll < 0.12) return delta(seq, item, `${seq} `, {}, { streamKind: "reasoning_text", itemId: `${item}-thought` });
      return delta(seq, item, `${seq} `);
    });
  };
  const readers = {
    "a merged stream": () => new Reader(true),
    "any other stream": () => new Reader(false),
    "any other stream, building its cursor from the frame's own number": () => new Reader(false, (json) => ({ seq: JSON.parse(json).seq })),
  };

  it.each(Object.entries(readers))("ends with exactly the full text, cut once at each boundary: %s", (_name, reader) => {
    for (let seed = 1; seed <= 8; seed++) {
      const frames = story(seed, 160), early = filled(frames.slice(0, 120)), late = filled(frames);
      const uncut = early.resume({ seq: 0 }, 120, true, sent)!.length;
      for (let cut = 0; cut <= uncut; cut++) {
        const stream = reader();
        stream.connect(early, 120, cut);
        // More was written while it was away, so what is left merges differently.
        expect(stream.connect(late, 160, Infinity)).toBe(true);
        expect(texts(stream.got), `seed ${seed}, cut ${cut}`).toEqual(whole(frames));
      }
    }
  });

  it.each(Object.entries(readers))("ends with exactly the full text, cut again and again while the replies go on: %s", (_name, reader) => {
    for (let seed = 1; seed <= 20; seed++) {
      const next = random(seed * 7), frames = story(seed, 400), buffer = new ReplayBuffer(), stream = reader();
      let written = 0, done = false;
      while (!done && stream.connects <= frames.length) {
        for (const upTo = Math.min(frames.length, written + Math.floor(next() * 40)); written < upTo; written++) buffer.push(frames[written]!);
        done = stream.connect(buffer, written, 1 + Math.floor(next() * 3)) && written === frames.length;
      }
      expect(done).toBe(true);
      expect(stream.connects).toBeGreaterThan(10);
      expect(texts(stream.got), `seed ${seed}`).toEqual(whole(frames));
      const others = (list: { json: string | null }[]) => list.filter(({ json }) => json?.includes('"kind":"message"')).map(({ json }) => json);
      expect(others(stream.got)).toEqual(others(frames));
    }
  });
});
