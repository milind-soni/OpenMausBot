import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceProbeSample } from "../../../shared/voice-latency-probe";

import { setLocale } from "../i18n";
import { Speaker } from "./index";
import { userError } from "../../../server/user-errors";

class FakeMediaElementSource {
  static latest: FakeMediaElementSource | null = null;
  connected = false;
  connect = vi.fn(() => {
    this.connected = true;
    FakeMediaElementSource.latest = this;
  });
  disconnect = vi.fn(() => { this.connected = false; });
}

class FakeAudio {
  static latest: FakeAudio | null = null;
  static started: string[] = [];

  playbackRate = 1;
  preservesPitch = false;
  src = "";
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  pause = vi.fn();
  load = vi.fn();
  removeAttribute = vi.fn();

  constructor() {
    FakeAudio.latest = this;
  }

  play = vi.fn(async function (this: FakeAudio) {
    FakeAudio.latest = this;
    FakeAudio.started.push(`clip-${FakeAudio.started.length + 1}`);
  });
}

class FakeAudioContext {
  static created = 0;
  static latest: FakeAudioContext | null = null;

  state: "running" | "suspended" = "suspended";
  destination = {};
  mediaTap: FakeMediaElementSource | null = null;
  resume = vi.fn(async () => { this.state = "running"; });
  suspend = vi.fn(async () => { this.state = "suspended"; });
  createMediaElementSource = vi.fn(() => {
    this.mediaTap = new FakeMediaElementSource();
    return this.mediaTap;
  });

  constructor() {
    FakeAudioContext.created += 1;
    FakeAudioContext.latest = this;
  }
}

function installAudio(): void {
  FakeAudio.latest = null;
  FakeAudio.started = [];
  FakeMediaElementSource.latest = null;
  FakeAudioContext.created = 0;
  FakeAudioContext.latest = null;
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:voice-test");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("Speaker lifecycle", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    installAudio();
  });

  it("settles an in-progress speak when stop interrupts audio", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/prepare")
          ? json({ ready: true, utterances: ["Hello there."] })
          : new Response(new Blob(["mp3"]), { status: 200 }),
      ),
    );
    const speaker = new Speaker();
    const speaking = speaker.speak("Hello there.");
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());

    speaker.stop();

    await expect(speaking).resolves.toBeUndefined();
    expect(FakeAudio.latest!.pause).toHaveBeenCalled();
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("aborts preparation when stopped instead of leaving a request alive", async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      }),
    );
    const speaker = new Speaker();
    const speaking = speaker.speak("A long response");

    speaker.stop();

    await expect(speaking).resolves.toBeUndefined();
    expect(signal?.aborted).toBe(true);
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("passes a per-bot voice through preparation and synthesis", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return String(input).endsWith("/prepare")
          ? json({ ready: true, utterances: ["Distinct voice."] })
          : new Response(new Blob(["mp3"]), { status: 200 });
      }),
    );
    const speaker = new Speaker();
    const speaking = speaker.speak("Distinct voice.", { voiceId: "voice-bot", playbackRate: 1.5 });
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());
    FakeAudio.latest!.onended?.();
    await speaking;

    expect(FakeAudio.latest!.playbackRate).toBe(1.5);
    expect(FakeAudio.latest!.preservesPitch).toBe(true);
    expect(bodies).toEqual([
      { text: "Distinct voice.", voiceId: "voice-bot" },
      { text: "Distinct voice.", voiceId: "voice-bot" },
    ]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:voice-test");
  });

  it.each([
    ["http", "splitter unavailable"],
    ["network", "connection lost"],
    ["unconfigured", "Set up a voice provider in an agent profile on this computer, then pick a voice for the agent."],
  ])("leaves preparation with an error after a %s failure", async (failure, error) => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      if (failure === "network") throw new Error(error);
      return failure === "http"
        ? new Response(JSON.stringify({ error }), { status: 503 })
        : json({ ready: false });
    });
    const speaker = new Speaker();

    await speaker.speak("Fixture reply", { botId: "bot", messageId: "reply" });

    expect(speaker.state).toEqual({ status: "idle", error });
    expect(speaker.isSpeaking("reply")).toBe(false);
    expect(signal?.aborted).toBe(true);
  });

  it("does not publish an old preparation failure over a newer stream", async () => {
    const response = deferredResponse();
    vi.stubGlobal("fetch", () => response.promise);
    const speaker = new Speaker();
    const old = speaker.speak("Old reply", { messageId: "old" });
    const current = speaker.begin({ messageId: "current" });

    response.resolve(new Response(JSON.stringify({ error: "old failure" }), { status: 503 }));
    await old;

    expect(speaker.state).toEqual({ status: "preparing", messageId: "current" });
    current.cancel();
  });

  it("stops active audio before publishing a stream failure", async () => {
    vi.stubGlobal("fetch", async () => new Response(new Blob(["mp3"])));
    const speaker = new Speaker();
    const stream = speaker.begin({ messageId: "reply" });
    stream.push("Playing block.");
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());
    const audio = FakeAudio.latest!;

    stream.fail("splitter unavailable");
    await stream.end();

    expect(audio.pause).toHaveBeenCalled();
    expect(audio.onended).toBeNull();
    expect(speaker.state).toEqual({ status: "idle", error: "splitter unavailable" });
  });

  it("does not stop a newer stream's audio when an old stream fails", async () => {
    vi.stubGlobal("fetch", async () => new Response(new Blob(["mp3"])));
    const speaker = new Speaker();
    const old = speaker.begin({ messageId: "old" });
    const current = speaker.begin({ messageId: "current" });
    current.push("Current block.");
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());
    const audio = FakeAudio.latest!;

    old.fail("old failure");
    await old.end();

    expect(audio.pause).not.toHaveBeenCalled();
    expect(speaker.state).toMatchObject({ status: "speaking", messageId: "current" });
    audio.onended?.();
    await current.end();
  });
});

describe("coded voice refusals", () => {
  beforeEach(() => { FakeAudio.latest = null; });

  afterEach(() => {
    setLocale("en");
    vi.unstubAllGlobals();
  });

  it.each([
    ["en", "voice utterances are limited to 500 characters"],
    ["pt-br", "Cada trecho de fala pode ter no máximo 500 caracteres"],
  ])("shows an oversized prepared utterance refusal in %s", async (locale, expected) => {
    setLocale(locale);
    const text = "Tudo bem. ".repeat(80);
    const utterances = [text.trim()];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => String(input).endsWith("/prepare")
      ? json({ ready: true, utterances })
      : Response.json(userError("serverError.voice.utteranceTooLong"), { status: 413 })));
    const speaker = new Speaker();
    await speaker.speak(text);
    expect(speaker.state).toEqual({ status: "idle", error: expected });
    expect(FakeAudio.latest).toBeNull();
  });

  it.each(["prepare", "speak"])("consumes string error params from /%s", async (phase) => {
    setLocale("pt-br");
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => String(input).endsWith("/prepare") && phase === "speak"
      ? json({ ready: true, utterances: ["Hello there."] })
      : Response.json(userError("serverError.owner.choose", { team: "Aurora" }), { status: 400 })));
    const speaker = new Speaker();
    await speaker.speak("Hello there.");
    expect(speaker.state.error).toBe("Escolha alguém de Aurora.");
  });

  it.each([undefined, "activity.tool.team.decide", "serverError.future.voice"])("keeps the raw diagnostic for unsupported error key %s", async (errorKey) => {
    setLocale("pt-br");
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => String(input).endsWith("/prepare")
      ? json({ ready: true, utterances: ["Hello there."] })
      : Response.json({ error: "upstream technical diagnostic", errorKey }, { status: 502 })));
    const speaker = new Speaker();
    await speaker.speak("Hello there.");
    expect(speaker.state.error).toBe("upstream technical diagnostic");
  });
});

describe("external voice claims", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    installAudio();
  });

  it("a new claim pauses the previous holder, and a stale release cannot clear the newer claim", () => {
    const speaker = new Speaker();
    const first = vi.fn();
    const releaseFirst = speaker.claimExternalVoice(first);
    const second = vi.fn();

    speaker.claimExternalVoice(second);

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    releaseFirst();
    speaker.stop();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("a stale release cannot clear a newer claim that reuses the same callback", () => {
    const speaker = new Speaker();
    const pause = vi.fn();
    const releaseFirst = speaker.claimExternalVoice(pause);

    speaker.claimExternalVoice(pause);

    expect(pause).toHaveBeenCalledTimes(1);
    releaseFirst();
    speaker.stop();
    expect(pause).toHaveBeenCalledTimes(2);
  });

  it("starting an utterance pauses the holder — call mode takes the voice", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/prepare")
          ? json({ ready: true, utterances: ["Incoming."] })
          : new Response(new Blob(["mp3"]), { status: 200 }),
      ),
    );
    const speaker = new Speaker();
    const pause = vi.fn();
    speaker.claimExternalVoice(pause);

    const speaking = speaker.speak("Incoming.");

    expect(pause).toHaveBeenCalledTimes(1);
    speaker.stop();
    await speaking;
  });

  it("claiming during an utterance stops the utterance — a note takes the voice", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/prepare")
          ? json({ ready: true, utterances: ["Talking."] })
          : new Response(new Blob(["mp3"]), { status: 200 }),
      ),
    );
    const speaker = new Speaker();
    const speaking = speaker.speak("Talking.");
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());

    speaker.claimExternalVoice(vi.fn());

    await expect(speaking).resolves.toBeUndefined();
    expect(FakeAudio.latest!.pause).toHaveBeenCalled();
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("release clears the claim, and releasing twice is safe", () => {
    const speaker = new Speaker();
    const pause = vi.fn();
    const release = speaker.claimExternalVoice(pause);

    release();
    release();
    speaker.stop();

    expect(pause).not.toHaveBeenCalled();
  });
});

function deferredResponse(): { promise: Promise<Response>; resolve: (response: Response) => void } {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((settled) => {
    resolve = settled;
  });
  return { promise, resolve };
}

interface SynthGate {
  settled: boolean;
  signal: AbortSignal | undefined;
  respond: (response: Response) => void;
}

describe("prefetch window", () => {
  let gates: SynthGate[] = [];
  let synthOrder: string[] = [];
  let playedClips: string[] = [];
  let peakSynthesis = 0;

  const clip = () => new Response(new Blob(["mp3"]), { status: 200 });

  beforeEach(() => {
    FakeAudio.latest = null;
    gates = [];
    synthOrder = [];
    playedClips = [];
    peakSynthesis = 0;
    vi.restoreAllMocks();
    installAudio();
    playedClips = FakeAudio.started;
  });

  function installTts(utterances: string[]): void {
    let synthesizing = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/prepare")) {
          return Promise.resolve(json({ ready: true, utterances }));
        }
        // The Speaker serializes { text, voiceId } itself; the cast reads back what it sent.
        const body = JSON.parse(String(init?.body)) as { text: string };
        synthOrder.push(body.text);
        synthesizing += 1;
        peakSynthesis = Math.max(peakSynthesis, synthesizing);
        const deferred = deferredResponse();
        const gate: SynthGate = {
          settled: false,
          signal: init?.signal ?? undefined,
          respond: (response: Response) => {
            gate.settled = true;
            synthesizing -= 1;
            deferred.resolve(response);
          },
        };
        gates.push(gate);
        return deferred.promise;
      }),
    );
  }

  it("keeps at most three blocks in flight, starting block j+3 only after block j has played", async () => {
    installTts(["B0", "B1", "B2", "B3", "B4"]);
    const speaker = new Speaker();
    const speaking = speaker.speak("five blocks");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2"]));

    gates[0]!.respond(clip());
    await vi.waitFor(() => expect(playedClips).toEqual(["clip-1"]));
    expect(synthOrder).toEqual(["B0", "B1", "B2"]);

    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2", "B3"]));

    gates[1]!.respond(clip());
    await vi.waitFor(() => expect(playedClips).toEqual(["clip-1", "clip-2"]));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2", "B3", "B4"]));

    gates[2]!.respond(clip());
    await vi.waitFor(() => expect(playedClips).toHaveLength(3));
    FakeAudio.latest!.onended?.();
    gates[3]!.respond(clip());
    await vi.waitFor(() => expect(playedClips).toHaveLength(4));
    FakeAudio.latest!.onended?.();
    gates[4]!.respond(clip());
    await vi.waitFor(() => expect(playedClips).toHaveLength(5));
    FakeAudio.latest!.onended?.();
    await speaking;

    expect(peakSynthesis).toBe(3);
    expect(playedClips).toEqual([
      "clip-1",
      "clip-2",
      "clip-3",
      "clip-4",
      "clip-5",
    ]);
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("synthesizes blocks j+1 and j+2 while block j is still playing", async () => {
    installTts(["B0", "B1", "B2", "B3"]);
    const speaker = new Speaker();
    const speaking = speaker.speak("four blocks");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2"]));

    gates[0]!.respond(clip());
    await vi.waitFor(() => expect(playedClips).toEqual(["clip-1"]));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2", "B3"]));
    gates[1]!.respond(clip());
    await vi.waitFor(() => expect(playedClips).toEqual(["clip-1", "clip-2"]));

    expect(gates[2]!.settled).toBe(false);
    expect(gates[3]!.settled).toBe(false);

    gates[2]!.respond(clip());
    gates[3]!.respond(clip());
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(playedClips).toHaveLength(3));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(playedClips).toHaveLength(4));
    FakeAudio.latest!.onended?.();
    await speaking;

    expect(speaker.state).toEqual({ status: "idle" });
    expect(playedClips).toEqual(["clip-1", "clip-2", "clip-3", "clip-4"]);
  });

  it("plays prefetched blocks in order even when synthesis completes out of order", async () => {
    installTts(["B0", "B1", "B2"]);
    const speaker = new Speaker();
    const captions: string[] = [];
    speaker.subscribe((snapshot) => {
      if (snapshot.caption) captions.push(snapshot.caption);
    });
    const speaking = speaker.speak("three blocks");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2"]));

    gates[2]!.respond(clip());
    gates[1]!.respond(clip());
    expect(playedClips).toEqual([]);

    gates[0]!.respond(clip());
    await vi.waitFor(() => expect(playedClips).toEqual(["clip-1"]));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(playedClips).toEqual(["clip-1", "clip-2"]));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(playedClips).toEqual(["clip-1", "clip-2", "clip-3"]));
    FakeAudio.latest!.onended?.();
    await speaking;

    expect(captions).toEqual(["B0", "B1", "B2"]);
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("starts rendering a streamed block while the block before it is still playing", async () => {
    installTts([]);
    const speaker = new Speaker();
    const stream = speaker.begin({ botId: "bot" });
    stream.push("B0");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0"]));
    gates[0]!.respond(clip());
    await vi.waitFor(() => expect(playedClips).toEqual(["clip-1"]));

    stream.push("B1");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1"]));

    gates[1]!.respond(clip());
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(playedClips).toEqual(["clip-1", "clip-2"]));
    const ending = stream.end();
    FakeAudio.latest!.onended?.();
    await ending;

    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("surfaces a prefetched block's error only after earlier blocks finish playing", async () => {
    installTts(["B0", "B1", "B2"]);
    const speaker = new Speaker();
    const speaking = speaker.speak("fails midway");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2"]));

    gates[0]!.respond(clip());
    gates[1]!.respond(
      new Response(JSON.stringify({ error: "voice exploded" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
    gates[2]!.respond(clip());
    await vi.waitFor(() => expect(playedClips).toEqual(["clip-1"]));
    expect(speaker.state).toEqual({ status: "speaking", caption: "B0" });

    FakeAudio.latest!.onended?.();
    await expect(speaking).resolves.toBeUndefined();
    expect(speaker.state).toEqual({ status: "idle", error: "voice exploded" });
    expect(playedClips).toEqual(["clip-1"]);
  });

  it("aborts the prefetched syntheses left in flight when a block fails to render", async () => {
    installTts(["B0", "B1", "B2"]);
    const speaker = new Speaker();
    const speaking = speaker.speak("fails on the first block");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2"]));

    gates[0]!.respond(
      new Response(JSON.stringify({ error: "voice exploded" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(speaking).resolves.toBeUndefined();

    expect(speaker.state).toEqual({ status: "idle", error: "voice exploded" });
    expect(gates[1]!.signal?.aborted).toBe(true);
    expect(gates[2]!.signal?.aborted).toBe(true);
    expect(playedClips).toEqual([]);
  });

  it("aborts the prefetched syntheses left in flight when playback fails", async () => {
    installTts(["B0", "B1", "B2"]);
    let failOnce = true;
    vi.stubGlobal("Audio", class extends FakeAudio {
      play = vi.fn(async function (this: FakeAudio) {
        if (failOnce) {
          failOnce = false;
          throw new Error("NotAllowedError");
        }
        FakeAudio.latest = this;
        FakeAudio.started.push(`clip-${FakeAudio.started.length + 1}`);
      });
    });
    const speaker = new Speaker();
    const speaking = speaker.speak("fails to play");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2"]));

    gates[0]!.respond(clip());
    await expect(speaking).resolves.toBeUndefined();

    expect(speaker.state).toEqual({ status: "idle", error: "The generated voice clip couldn't be played." });
    expect(gates[1]!.signal?.aborted).toBe(true);
    expect(gates[2]!.signal?.aborted).toBe(true);
    expect(playedClips).toEqual([]);
    expect(FakeAudioContext.latest!.state).toBe("suspended");
  });
});

describe("one output stream", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    installAudio();
  });

  function tts(utterances: string[]): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/prepare") ? json({ ready: true, utterances }) : new Response(new Blob(["wav"]), { status: 200 }),
      ),
    );
  }

  async function playThrough(count: number): Promise<void> {
    for (let i = 1; i <= count; i++) {
      await vi.waitFor(() => expect(FakeAudio.started).toHaveLength(i));
      FakeAudio.latest!.onended?.();
    }
  }

  it("plays every block of a reply through one context", async () => {
    tts(["B0", "B1", "B2", "B3", "B4"]);
    const speaker = new Speaker();
    const speaking = speaker.speak("five blocks");
    await playThrough(5);
    await speaking;

    expect(FakeAudio.started).toEqual(["clip-1", "clip-2", "clip-3", "clip-4", "clip-5"]);
    expect(FakeAudioContext.created).toBe(1);
    expect(FakeMediaElementSource.latest!.connected).toBe(true);
    expect(FakeAudioContext.latest!.state).toBe("suspended");
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("stops and disconnects the playing clip, and lets the output sleep", async () => {
    tts(["Talking."]);
    const speaker = new Speaker();
    const speaking = speaker.speak("Talking.");
    await vi.waitFor(() => expect(FakeAudio.started).toHaveLength(1));
    const playing = FakeAudio.latest!;
    expect(FakeAudioContext.latest!.state).toBe("running");

    speaker.stop();

    await expect(speaking).resolves.toBeUndefined();
    expect(playing.pause).toHaveBeenCalled();
    expect(playing.onended).toBeNull();
    expect(FakeAudioContext.latest!.state).toBe("suspended");
  });

  it("never settles a clip once stop overtakes playback", async () => {
    let releasePlay!: () => void;
    const playGate = new Promise<void>((r) => { releasePlay = r; });
    const basePlay = FakeAudio.prototype.play;
    FakeAudio.prototype.play = vi.fn(async function (this: FakeAudio) {
      await playGate;
      return basePlay.call(this);
    });
    tts(["Late."]);
    const speaker = new Speaker();
    const speaking = speaker.speak("Late.");
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());

    speaker.stop();
    releasePlay();
    await speaking;

    expect(FakeAudio.latest!.pause).toHaveBeenCalled();
    expect(speaker.state).toEqual({ status: "idle" });
    FakeAudio.prototype.play = basePlay;
  });

  it("wakes the same context for the next reply", async () => {
    tts(["One."]);
    const speaker = new Speaker();
    const first = speaker.speak("One.");
    await playThrough(1);
    await first;
    const context = FakeAudioContext.latest!;
    expect(context.state).toBe("suspended");

    const second = speaker.speak("One.");
    await vi.waitFor(() => expect(FakeAudio.started).toHaveLength(2));
    expect(FakeAudioContext.created).toBe(1);
    expect(context.state).toBe("running");
    FakeAudio.latest!.onended?.();
    await second;
  });
});

describe("stream identification", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    installAudio();
  });

  it("adopts the completed message id into the snapshot and probe records", async () => {
    const probe: VoiceProbeSample[] = [];
    vi.stubGlobal("window", { __ombVoiceProbe: probe });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/prepare")
          ? json({ ready: true, utterances: ["Hello.", "Bye."] })
          : new Response(new Blob(["mp3"]), { status: 200 }),
      ),
    );
    const captions: string[] = [];
    const speaker = new Speaker();
    const stream = speaker.begin({ botId: "bot" });
    expect(speaker.state).toEqual({ status: "preparing", botId: "bot" });
    expect(speaker.isSpeaking("m9")).toBe(false);
    speaker.subscribe((snapshot) => {
      if (snapshot.caption) captions.push(snapshot.caption);
    });
    stream.identify("m9");
    expect(speaker.state).toEqual({ status: "preparing", botId: "bot", messageId: "m9" });
    expect(speaker.isSpeaking("m9")).toBe(true);
    for (const block of await stream.prepare("Hello. Bye.")) stream.push(block);
    for (const caption of ["Hello.", "Bye."]) {
      await vi.waitFor(() => expect(captions).toContain(caption));
      FakeAudio.latest!.onended?.();
    }
    await stream.end();
    expect(speaker.state).toEqual({ status: "idle" });
    const sample = probe.find((entry) => entry.messageId === "m9");
    expect(sample?.blockCount).toBe(2);
    expect(sample?.blocks).toHaveLength(2);
    expect(sample?.blocks[0]?.renderStartAt).toBeDefined();
  });

  it("cancel tears down only the stream that is still current", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/prepare")
          ? json({ ready: true, utterances: ["Old."] })
          : new Response(new Blob(["mp3"]), { status: 200 }),
      ),
    );
    const speaker = new Speaker();
    const first = speaker.begin({});
    first.push("Old.");
    const second = speaker.begin({});

    first.cancel();
    expect(speaker.state).toEqual({ status: "preparing" });

    second.cancel();
    expect(speaker.state).toEqual({ status: "idle" });
  });
});

describe("local system voice stream", () => {
  const makeSynth = () => ({
    speak: vi.fn(),
    cancel: vi.fn(),
    getVoices: (): SpeechSynthesisVoice[] => [],
  });
  let synth = makeSynth();
  let spoken: FakeUtterance[] = [];

  class FakeUtterance {
    text: string;
    voice: SpeechSynthesisVoice | null = null;
    rate = 1;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((event: { error: string }) => void) | null = null;

    constructor(text: string) {
      this.text = text;
      spoken.push(this);
    }
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    synth = makeSynth();
    spoken = [];
    vi.stubGlobal("window", {
      ogb: { remoteClient: { active: true }, platform: "darwin" },
      speechSynthesis: synth,
      SpeechSynthesisUtterance: FakeUtterance,
    });
  });

  it("resets the preparing state when nothing was ever pushed", async () => {
    const speaker = new Speaker();
    const stream = speaker.begin({ botId: "bot" });
    expect(speaker.state).toEqual({ status: "preparing", botId: "bot" });
    expect(speaker.isSpeaking()).toBe(true);

    await stream.end();

    expect(speaker.state).toEqual({ status: "idle" });
    expect(speaker.isSpeaking()).toBe(false);
  });

  it("does not speak a block queued before a newer stream took over", async () => {
    const speaker = new Speaker();
    const first = speaker.begin({ botId: "bot" });
    first.push("Stale words.");
    const second = speaker.begin({ botId: "bot", playbackRate: 1.75 });
    second.identify("m2");

    await first.end();
    expect(synth.speak).not.toHaveBeenCalled();

    second.push("Fresh words.");
    await vi.waitFor(() => expect(spoken.map((utterance) => utterance.text)).toEqual(["Fresh words."]));
    expect(spoken[0]!.rate).toBe(1.75);
    spoken[0]!.onstart?.();
    expect(speaker.state).toEqual({ status: "speaking", botId: "bot", messageId: "m2", caption: "Fresh words." });
    spoken[0]!.onend?.();
    await second.end();
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("surfaces a failure and resets a live stream", () => {
    const speaker = new Speaker();
    const stream = speaker.begin({ botId: "bot" });

    stream.fail("splitter down");

    expect(speaker.state).toEqual({ status: "idle", error: "splitter down" });
  });

  it("cancel silences only a stream that is still current", () => {
    const speaker = new Speaker();
    const first = speaker.begin({ botId: "bot" });
    const second = speaker.begin({ botId: "bot" });
    const cancelsBefore = synth.cancel.mock.calls.length;

    first.cancel();
    expect(speaker.state).toEqual({ status: "preparing", botId: "bot" });
    expect(synth.cancel.mock.calls.length).toBe(cancelsBefore);

    second.cancel();
    expect(speaker.state).toEqual({ status: "idle" });
    expect(synth.cancel.mock.calls.length).toBe(cancelsBefore + 1);
  });
});


describe("OpenAI voice error language", () => {
  beforeEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it("localizes a new server error and preserves an unknown error fallback", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => String(input).endsWith("/prepare")
      ? json({ ready: true, utterances: ["fixture text"] })
      : new Response(JSON.stringify({ error: "English fallback", errorKey: "voice.openai.error.auth" }), { status: 502 }));
    vi.stubGlobal("fetch", fetch);
    const speaker = new Speaker();
    try {
      await speaker.speak("fixture text");
      expect(speaker.state.error).toContain("OpenAI rejected the API key");
      fetch.mockImplementation(async (input) => String(input).endsWith("/prepare")
        ? json({ ready: true, utterances: ["fixture text"] })
        : new Response(JSON.stringify({ error: "future fallback", errorKey: "voice.future" }), { status: 502 }));
      await speaker.speak("fixture text");
      expect(speaker.state.error).toBe("future fallback");
    } finally { setLocale("en"); }
  });
});
