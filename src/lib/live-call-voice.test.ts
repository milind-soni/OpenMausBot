import { describe, expect, it, vi } from "vitest";
import { CallVoice, type CallVoiceSink } from "./live-call-voice";

interface Played {
  opts: { botId?: string; voiceId?: string; messageId?: string; playbackRate?: number; onDrained?: () => void };
  pushes: string[];
  cancelled: boolean;
  finish: () => void;
  /** Everything pushed so far has played; the stream stays open. */
  drain: () => void;
}

/** A speaker whose streams play until the test finishes them. */
function fakeSpeaker() {
  const streams: Played[] = [];
  const sink: CallVoiceSink = {
    begin(opts) {
      let drained!: () => void;
      const done = new Promise<void>((resolve) => { drained = resolve; });
      const played: Played = { opts, pushes: [], cancelled: false, finish: () => drained(), drain: () => opts.onDrained?.() };
      streams.push(played);
      return {
        push: (block) => { played.pushes.push(block); },
        end: () => done,
        prepare: async (text) => [text],
        identify: () => {},
        cancel: () => { played.cancelled = true; drained(); },
        fail: () => { drained(); },
      };
    },
    prepareText: async (text) => text.split(/(?<=[.!?])\s+/),
  };
  return { sink, streams };
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};
const target = { botId: "bot", threadId: "t1", voiceId: "Samantha", playbackRate: 1.25 };

describe("a verbatim call's voice", () => {
  it("speaks only for its own call's chat", () => {
    const voice = new CallVoice(fakeSpeaker().sink);
    expect(voice.speaksFor("t1")).toBeNull();
    voice.start(target);
    expect(voice.speaksFor("t1")).toEqual(target);
    expect(voice.speaksFor("t2")).toBeNull();
    voice.stop();
    expect(voice.speaksFor("t1")).toBeNull();
  });

  it("queues a second reply behind the first instead of cutting it off, and says each block once", async () => {
    const { sink, streams } = fakeSpeaker();
    const voice = new CallVoice(sink);
    const speaking = vi.fn();
    voice.start(target, { speaking });
    const reply = voice.begin({ botId: "bot", voiceId: "Samantha" });
    reply.push("Two meetings today.");
    const update = voice.begin({ botId: "bot", voiceId: "Samantha" });
    update.push("Bo sent the report.");
    void update.end();
    expect(streams).toHaveLength(1);
    expect(streams[0]!.pushes).toEqual(["Two meetings today."]);
    reply.push("The first is at nine.");
    void reply.end();
    expect(streams[0]!.pushes).toEqual(["Two meetings today.", "The first is at nine."]);
    expect(speaking).toHaveBeenCalledWith(true);
    streams[0]!.finish();
    await settle();
    expect(streams).toHaveLength(2);
    expect(streams[0]!.cancelled).toBe(false);
    expect(streams[1]!.pushes).toEqual(["Bo sent the report."]);
    streams[1]!.finish();
    await settle();
    expect(speaking.mock.calls).toEqual([[true], [false]]);
  });

  it("waits while the person is talking, then speaks", async () => {
    const { sink, streams } = fakeSpeaker();
    const voice = new CallVoice(sink);
    voice.start(target);
    voice.hearingChanged(true);
    voice.say("Here's an update: the build passed.");
    await settle();
    expect(streams).toEqual([]);
    voice.hearingChanged(false);
    expect(streams).toHaveLength(1);
    expect(streams[0]!.pushes).toEqual(["Here's an update: the build passed."]);
    expect(streams[0]!.opts).toMatchObject({ botId: "bot", voiceId: "Samantha", playbackRate: 1.25 });
  });

  it("stops when the person talks over it, drops what it was saying, and picks up the reply's next words", async () => {
    const { sink, streams } = fakeSpeaker();
    const voice = new CallVoice(sink);
    const interrupted = vi.fn();
    voice.start(target, { interrupted });
    const reply = voice.begin({ botId: "bot" });
    reply.push("A long answer.");
    const notice = voice.begin({ botId: "bot" });
    notice.push("I want to run a command. May I?");
    void notice.end();
    voice.hearingChanged(true);
    expect(streams[0]!.cancelled).toBe(true);
    expect(interrupted).toHaveBeenCalledTimes(1);
    reply.push("After you spoke.");
    expect(streams).toHaveLength(1);
    voice.hearingChanged(false);
    expect(streams).toHaveLength(2);
    expect(streams[1]!.pushes).toEqual(["After you spoke."]);
    void reply.end();
    streams[1]!.finish();
    await settle();
    expect(streams[2]!.pushes).toEqual(["I want to run a command. May I?"]);
    expect(streams.flatMap((stream) => stream.pushes).filter((block) => block === "A long answer.")).toHaveLength(1);
  });

  it("says nothing once the call has ended", async () => {
    const { sink, streams } = fakeSpeaker();
    const voice = new CallVoice(sink);
    voice.start(target);
    const reply = voice.begin({ botId: "bot" });
    reply.push("One.");
    voice.stop();
    expect(streams[0]!.cancelled).toBe(true);
    reply.push("Two.");
    voice.say("Goodbye.");
    await settle();
    expect(streams).toHaveLength(1);
  });

  it("lets a line be said while a reply waits for its next words, and is quiet meanwhile", async () => {
    const { sink, streams } = fakeSpeaker();
    const voice = new CallVoice(sink);
    const speaking = vi.fn();
    const interrupted = vi.fn();
    voice.start(target, { speaking, interrupted });
    const reply = voice.begin({ botId: "bot" });
    reply.push("Let me check.");
    streams[0]!.drain();
    expect(speaking.mock.calls).toEqual([[true], [false]]);
    voice.hearingChanged(true);
    expect(interrupted).not.toHaveBeenCalled();
    expect(streams[0]!.cancelled).toBe(false);
    voice.hearingChanged(false);
    reply.push("Still looking.");
    expect(streams).toHaveLength(1);
    expect(streams[0]!.pushes).toEqual(["Let me check.", "Still looking."]);
    streams[0]!.drain();
    voice.say("I want to run a command. May I? Please say yes or no.");
    await settle();
    expect(streams).toHaveLength(2);
    expect(streams[0]!.cancelled).toBe(true);
    expect(streams[1]!.pushes).toEqual(["I want to run a command.", "May I?", "Please say yes or no."]);
    reply.push("Found it.");
    expect(streams).toHaveLength(2);
    streams[1]!.finish();
    await settle();
    expect(streams[2]!.pushes).toEqual(["Found it."]);
    expect(streams.flatMap((stream) => stream.pushes).filter((block) => block === "Let me check.")).toHaveLength(1);
  });
});
