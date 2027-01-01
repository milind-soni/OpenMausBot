import { afterEach, describe, expect, it, vi } from "vitest";
import { redactSecretsInText } from "../../shared/redact";
import type { RuntimeEvent } from "../../shared/runtime-events";
import type { LiveCallState, LiveCallStatus } from "../../shared/wire";
import type { ReplySpeechSink, SpokenReplyOwner } from "./spoken-reply-stream";
import { speechOwner, SpokenReplyStream } from "./spoken-reply-stream";
import { callVoice } from "./live-call-voice";

interface FakeHandle {
  opts: { botId?: string; voiceId?: string; messageId?: string; playbackRate?: number };
  pushes: string[];
  inputs: string[];
  identified: (string | undefined)[];
  cancels: number;
  ends: number;
  failure: string | null;
}

/** Mirrors the committed splitter's contract: the whole text is redacted
 * first, blocks close at sentence separators, and the trailing piece stays
 * open until a later block exists. */
function fakeSpeech(prepareOverride?: (text: string) => string[] | Promise<string[]>) {
  const handles: FakeHandle[] = [];
  const sink: ReplySpeechSink = {
    begin(opts) {
      const handle: FakeHandle = { opts, pushes: [], inputs: [], identified: [], cancels: 0, ends: 0, failure: null };
      handles.push(handle);
      const split = prepareOverride ?? ((text: string) => redactSecretsInText(text).split(/(?<=[.!?])\s+/).filter(Boolean));
      return {
        push: (block) => {
          handle.pushes.push(block);
        },
        end: async () => {
          handle.ends += 1;
        },
        prepare: async (text) => {
          handle.inputs.push(text);
          return split(text);
        },
        identify: (messageId) => {
          handle.identified.push(messageId);
        },
        cancel: () => {
          handle.cancels += 1;
        },
        fail: (error) => {
          handle.failure = error;
        },
      };
    },
  };
  return { sink, handles };
}

const owner: SpokenReplyOwner = { botId: "bot", voiceId: "vo" };
const base = { provider: "claude", threadId: "t", turnId: "turn-1", createdAt: "2026-10-17T12:00:00Z" };
const delta = (text: string, turnId = "turn-1"): RuntimeEvent =>
  ({ ...base, eventId: `${turnId}-d`, type: "content.delta", streamKind: "assistant_text", delta: text });
const turnDone = (ok: boolean, turnId = "turn-1"): RuntimeEvent => ({ ...base, eventId: `${turnId}-c`, type: "turn.completed", ok });
const turnStart = (turnId: string): RuntimeEvent => ({ ...base, eventId: `${turnId}-s`, type: "turn.started" });
const deltaIn = (threadId: string, text: string): RuntimeEvent =>
  ({ ...base, eventId: `${threadId}-d`, type: "content.delta", streamKind: "assistant_text", delta: text, threadId });
const toolStart = (turnId = "turn-1"): RuntimeEvent => ({ ...base, eventId: `${turnId}-i`, type: "item.started", itemType: "tool" });
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

describe("SpokenReplyStream", () => {
  it("uses a bot playback speed over the workspace speed and passes it to streaming speech", async () => {
    const state = {
      bots: [{ id: "bot", threadId: "t", speakReplies: true, voicePlaybackRate: 1.75 }],
      liveCall: null,
    };
    const resolved = speechOwner(state, "t", 1.25)!;
    expect(resolved.playbackRate).toBe(1.75);
    expect(speechOwner({ bots: [{ id: "bot", threadId: "t", speakReplies: true }], liveCall: null }, "t", 1.25)?.playbackRate).toBe(1.25);

    const { sink, handles } = fakeSpeech();
    new SpokenReplyStream(sink).onRuntimeEvent(delta("One two. Three "), resolved);
    await settle();
    expect(handles[0]!.opts.playbackRate).toBe(1.75);
  });

  it("pushes the first closed block before the completed message frame arrives", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("One two. Three "), owner);
    await settle();
    expect(handles).toHaveLength(1);
    expect(handles[0].pushes).toEqual(["One two."]);
    expect(handles[0].ends).toBe(0);
  });

  it("speaks each block exactly once and ends once the turn completes", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("One two. Three four. Five "), owner);
    await settle();
    expect(handles[0].pushes).toEqual(["One two.", "Three four."]);
    stream.completeBotText("t", "turn-1", "One two. Three four. Five six.", owner, "m1");
    stream.onRuntimeEvent(turnDone(true), owner);
    await settle();
    expect(handles[0].pushes).toEqual(["One two.", "Three four.", "Five six."]);
    expect(handles[0].ends).toBe(1);
  });

  it("identifies the streamed speech with its completed message id", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("One two. Three "), owner);
    await settle();
    expect(handles[0].opts).toEqual({ botId: "bot", voiceId: "vo" });
    stream.completeBotText("t", "turn-1", "One two. Three four.", owner, "m9");
    expect(handles[0].identified).toEqual(["m9"]);
    stream.onRuntimeEvent(turnDone(true), owner);
    await settle();
    expect(handles[0].pushes).toEqual(["One two.", "Three four."]);
    expect(handles[0].ends).toBe(1);
  });

  it("never speaks a credential that straddles delta chunk boundaries", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    const secret = "sk-ant-api03-" + "A".repeat(30);
    stream.onRuntimeEvent(delta(`First sentence. The key sk-`), owner);
    await settle();
    stream.onRuntimeEvent(delta(`ant-api03-${"A".repeat(30)} is done. Last words. `), owner);
    await settle();
    const noPrefixAnywhere = (spoken: string) => {
      for (let n = 2; n <= secret.length; n += 1) expect(spoken).not.toContain(secret.slice(0, n));
    };
    noPrefixAnywhere(handles[0].pushes.join(" "));
    stream.completeBotText("t", "turn-1", `First sentence. The key ${secret} is done. Last words.`, owner);
    stream.onRuntimeEvent(turnDone(true), owner);
    await settle();
    const spoken = handles[0].pushes.join(" ");
    noPrefixAnywhere(spoken);
    expect(spoken).toContain("«redacted");
    expect(handles[0].pushes).toEqual([
      "First sentence.",
      `The key ${redactSecretsInText(secret)} is done.`,
      "Last words.",
    ]);
  });

  it("redacts credentials and private keys in the authoritative completed frame", async () => {
    // A splitter that does no redaction of its own: the stream must.
    const { sink, handles } = fakeSpeech((text) => text.split(/(?<=[.!?])\s+/).filter(Boolean));
    const stream = new SpokenReplyStream(sink);
    const secret = "sk-ant-api03-" + "B".repeat(30);
    const pem = `-----BEGIN PRIVATE KEY-----\n${"K".repeat(64)}\n-----END PRIVATE KEY-----`;
    stream.completeBotText("t", "turn-1", `Done. The key ${secret} is hidden.\n${pem}`, owner);
    await settle();
    const spoken = handles[0].pushes.join(" ");
    expect(spoken).not.toContain(secret);
    expect(spoken).not.toContain("K".repeat(8));
    expect(spoken).toContain("«redacted");
  });

  it("speaks later deltas that arrive while the authoritative frame is preparing", async () => {
    const pending: { text: string; resolve: (blocks: string[]) => void }[] = [];
    const { sink, handles } = fakeSpeech((text) => {
      const { promise, resolve } = Promise.withResolvers<string[]>();
      pending.push({ text, resolve });
      return promise;
    });
    const release = async (index: number) => {
      pending[index].resolve(pending[index].text.split(/(?<=[.!?])\s+/).filter(Boolean));
      await settle();
    };
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("Item one done. Tail "), owner);
    await settle();
    expect(handles[0].pushes).toEqual([]); // still preparing: nothing closed yet
    stream.completeBotText("t", "turn-1", "Item one done. Full text.", owner, "m1");
    stream.onRuntimeEvent(delta("Item two opens. Second sentence. "), owner);
    await release(0); // buffered prepare lands; the authoritative branch keeps the item-two tail
    await release(1);
    expect(handles[0].pushes).toEqual(["Item one done.", "Full text."]);
    await release(2); // the surviving tail becomes a dirty pump
    expect(handles[0].inputs).toContain("Item two opens. Second sentence. ");
    expect(handles[0].pushes).toEqual(["Item one done.", "Full text.", "Item two opens."]);
    stream.onRuntimeEvent(turnDone(true), owner);
    await settle();
    expect(handles[0].pushes).toEqual(["Item one done.", "Full text.", "Item two opens."]);
    expect(handles[0].ends).toBe(1);
  });

  it("goes silent when the speak gates close at the completed frame", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("One. Two. Three "), owner);
    await settle();
    expect(handles[0].pushes.length).toBeGreaterThan(0);
    stream.completeBotText("t", "turn-1", "One. Two. Three four.", null);
    stream.onRuntimeEvent(turnDone(true), null);
    await settle();
    expect(handles[0].cancels).toBe(1);
    expect(handles[0].pushes).toEqual(["One.", "Two."]);
    expect(handles[0].ends).toBe(0);
    expect(handles).toHaveLength(1);
  });

  it("speaks the completed text outright when no deltas arrived", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    stream.completeBotText("t", "turn-1", "One. Two.", owner, "msg-1");
    await settle();
    expect(handles).toHaveLength(1);
    expect(handles[0].opts).toEqual({ botId: "bot", voiceId: "vo", messageId: "msg-1" });
    expect(handles[0].pushes).toEqual(["One.", "Two."]);
    expect(handles[0].ends).toBe(1);
    expect(handles[0].inputs).toEqual(["One. Two."]);
  });

  it("stops speech when the turn fails", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("One. Two. Three "), owner);
    await settle();
    stream.onRuntimeEvent(turnDone(false), owner);
    await settle();
    expect(handles[0].cancels).toBe(1);
    expect(handles[0].pushes).toEqual(["One.", "Two."]);
    expect(handles[0].ends).toBe(0);
  });

  it("cancels only the failing thread's stream", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("One. Two. "), owner);
    await settle();
    stream.onRuntimeEvent(deltaIn("u", "Other thread. "), owner);
    await settle();
    expect(handles).toHaveLength(2);
    stream.onRuntimeEvent(turnDone(false), owner);
    await settle();
    expect(handles[0].cancels).toBe(1);
    expect(handles[1].cancels).toBe(0);
    expect(handles[1].pushes).toEqual([]);
    expect(handles[1].ends).toBe(0);
  });

  it("holds back an unclosed private-key block until it closes", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("Safe intro. Also safe. -----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3Nza"), owner);
    await settle();
    expect(handles[0].pushes).toEqual(["Safe intro."]);
    stream.onRuntimeEvent(delta("C1lY2E=\n-----END OPENSSH PRIVATE KEY----- tail. "), owner);
    await settle();
    expect(handles[0].pushes).toEqual(["Safe intro.", "Also safe."]);
    stream.completeBotText(
      "t",
      "turn-1",
      "Safe intro. Also safe. -----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1lY2E=\n-----END OPENSSH PRIVATE KEY----- tail.",
      owner,
    );
    stream.onRuntimeEvent(turnDone(true), owner);
    await settle();
    const pemBlock = handles[0].pushes[2];
    expect(pemBlock).toContain("«redacted");
    expect(pemBlock).not.toContain("AAAAB3Nza");
  });

  it("speaks each item's text once across tool narration within one turn", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("Before the tool. More. "), owner);
    await settle();
    stream.completeBotText("t", "turn-1", "Before the tool. More.", owner, "m1");
    await settle();
    stream.onRuntimeEvent(toolStart(), owner);
    stream.onRuntimeEvent(delta("After the tool. Wrap up. "), owner);
    await settle();
    stream.completeBotText("t", "turn-1", "After the tool. Wrap up.", owner, "m2");
    stream.onRuntimeEvent(turnDone(true), owner);
    await settle();
    expect(handles).toHaveLength(1);
    expect(handles[0].pushes).toEqual(["Before the tool.", "More.", "After the tool.", "Wrap up."]);
    expect(handles[0].ends).toBe(1);
  });

  it("fails the stream when the splitter rejects", async () => {
    const { sink, handles } = fakeSpeech(() => {
      throw new Error("splitter down");
    });
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("One. Two. "), owner);
    await settle();
    expect(handles).toHaveLength(1);
    expect(handles[0].failure).toBe("splitter down");
    expect(handles[0].ends).toBe(0);
  });

  it("cancels only the called bot's speech when a live call takes the speaker", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    const liveCall = (botId: string, status: LiveCallStatus): LiveCallState =>
      ({ callId: "c1", botId, threadId: "t", client: "desktop", voice: "vo", startedAt: 1, status });
    stream.onRuntimeEvent(deltaIn("t1", "One. Two. Three "), owner);
    stream.onRuntimeEvent(deltaIn("t2", "Four. Five. Six "), { botId: "other", voiceId: "vo" });
    await settle();
    stream.onLiveCall(liveCall("bot", "live"));
    expect(handles[0].cancels).toBe(1);
    expect(handles[0].ends).toBe(0);
    stream.onLiveCall(liveCall("other", "ended"));
    stream.onLiveCall(null);
    expect(handles[1].cancels).toBe(0);
    expect(handles[1].pushes).toEqual(["Four.", "Five."]);
  });

  it("ends the open stream when a new turn starts", async () => {
    const { sink, handles } = fakeSpeech();
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(delta("One. Two. Three "), owner);
    await settle();
    stream.onRuntimeEvent(turnStart("turn-2"), owner);
    await settle();
    expect(handles[0].ends).toBe(1);
    stream.onRuntimeEvent(delta("Fresh. ", "turn-2"), owner);
    await settle();
    expect(handles).toHaveLength(2);
    expect(handles[1].pushes).toEqual([]);
  });

  describe("on a verbatim Live call this page holds", () => {
    const callOwner: SpokenReplyOwner = { botId: "bot", voiceId: "vo", call: true };

    it("speaks every reply in the call's chat, with speak-replies off and the call on, and nowhere else", () => {
      const state = {
        bots: [{ id: "bot", threadId: "t", voice: "vo", voicePlaybackRate: 1.5, speakReplies: false, tasks: [{ threadId: "t2" }] }],
        liveCall: { callId: "c1", botId: "bot", threadId: "t", client: "desktop" as const, voice: "Puck", startedAt: 1, status: "live" as const },
      };
      expect(speechOwner(state, "t")).toBeNull();
      callVoice.start({ botId: "bot", threadId: "t" });
      try {
        expect(speechOwner(state, "t", 1)).toEqual({ botId: "bot", voiceId: "vo", playbackRate: 1.5, call: true });
        expect(speechOwner(state, "t2")).toBeNull();
      } finally {
        callVoice.stop();
      }
      expect(speechOwner(state, "t")).toBeNull();
    });

    it("queues through the call's voice, which the call itself never silences", async () => {
      const plain = fakeSpeech();
      const call = fakeSpeech();
      const stream = new SpokenReplyStream(plain.sink, call.sink);
      stream.onRuntimeEvent(delta("One. Two "), callOwner);
      await settle();
      expect(plain.handles).toHaveLength(0);
      expect(call.handles[0]!.pushes).toEqual(["One."]);
      stream.onLiveCall({ callId: "c1", botId: "bot", threadId: "t", client: "desktop", voice: "Puck", startedAt: 1, status: "live" });
      expect(call.handles[0]!.cancels).toBe(0);
    });

    it("drops the rest of a message the person talked over, says the next one, and never repeats what was said", async () => {
      const { sink, handles } = fakeSpeech();
      const stream = new SpokenReplyStream(sink, sink);
      stream.onRuntimeEvent(delta("One. Two. Three "), callOwner);
      await settle();
      expect(handles[0]!.pushes).toEqual(["One.", "Two."]);
      stream.interrupt("t");
      stream.onRuntimeEvent(delta("four. Five. "), callOwner);
      await settle();
      stream.completeBotText("t", "turn-1", "One. Two. Three four. Five.", callOwner, "m1");
      await settle();
      expect(handles[0]!.pushes).toEqual(["One.", "Two."]);
      stream.onRuntimeEvent(delta("Okay, stopping. Anything "), callOwner);
      await settle();
      stream.completeBotText("t", "turn-1", "Okay, stopping. Anything else?", callOwner, "m2");
      stream.onRuntimeEvent(turnDone(true), callOwner);
      await settle();
      expect(handles[0]!.pushes).toEqual(["One.", "Two.", "Okay, stopping.", "Anything else?"]);
    });

    it("mutes nothing when the person talks after a message was complete", async () => {
      const { sink, handles } = fakeSpeech();
      const stream = new SpokenReplyStream(sink, sink);
      stream.onRuntimeEvent(delta("One. Two "), callOwner);
      stream.completeBotText("t", "turn-1", "One. Two.", callOwner, "m1");
      await settle();
      stream.interrupt("t");
      stream.onRuntimeEvent(delta("Three. Four "), callOwner);
      await settle();
      expect(handles[0]!.pushes).toEqual(["One.", "Two.", "Three."]);
    });
  });
});

describe("one window of the app speaks replies", () => {
  const state = { bots: [{ id: "bot", threadId: "t", speakReplies: true, voice: "vo" }], liveCall: null };
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

  /** A fresh page whose Web Locks API grants nothing until told. */
  async function waitingPage() {
    const asked: { name: string; hold: (lock: { name: string }) => Promise<void> }[] = [];
    vi.stubGlobal("navigator", { locks: { request: (name: string, hold: (lock: { name: string }) => Promise<void>) => { asked.push({ name, hold }); return new Promise<never>(() => {}); } } });
    vi.resetModules();
    const { speechOwner } = await import("./spoken-reply-stream");
    const { callVoice } = await import("./live-call-voice");
    return { asked, speechOwner, callVoice };
  }

  it("a page waiting for the lock speaks nothing until the browser grants it", async () => {
    const { asked, speechOwner } = await waitingPage();
    expect(asked.map((ask) => ask.name)).toEqual(["openmausbot.reply-speech"]);
    expect(speechOwner(state, "t")).toBeNull();
    void asked[0]!.hold({ name: "openmausbot.reply-speech" });
    expect(speechOwner(state, "t")).toEqual({ botId: "bot", voiceId: "vo" });
  });

  it("a verbatim Live call this page holds still speaks, the lock or not", async () => {
    const { asked, speechOwner, callVoice } = await waitingPage();
    callVoice.start({ botId: "bot", threadId: "t" });
    try {
      expect(speechOwner(state, "t")).toEqual({ botId: "bot", voiceId: "vo", call: true });
    } finally { callVoice.stop(); }
    expect(asked).toHaveLength(1);
  });

  it("a page with no Web Locks API speaks as before", async () => {
    vi.stubGlobal("navigator", {});
    vi.resetModules();
    const { speechOwner } = await import("./spoken-reply-stream");
    expect(speechOwner(state, "t")).toEqual({ botId: "bot", voiceId: "vo" });
  });
});

describe("a Take-turns call elsewhere", () => {
  const state = { bots: [{ id: "bot", threadId: "t", speakReplies: true, voice: "vo" }], liveCall: null };
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

  it("silences this window's read-aloud as a call on here does, and the end of it brings the voice back", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("localStorage", { getItem: (key: string) => key === "openmausbot.voiceCall.v1" ? String(Date.now()) : null });
    vi.resetModules();
    const { speechOwner } = await import("./spoken-reply-stream");
    expect(speechOwner(state, "t")).toBeNull();
    vi.stubGlobal("localStorage", { getItem: () => String(Date.now() - 10_000) });
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(1600);
      expect(speechOwner(state, "t")).toEqual({ botId: "bot", voiceId: "vo" });
    } finally { vi.useRealTimers(); }
  });
});
