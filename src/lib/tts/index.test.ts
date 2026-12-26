import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceProbeSample } from "../../../shared/voice-latency-probe";

import { setLocale } from "../i18n";
import { Speaker } from "./index";
import { userError } from "../../../server/user-errors";

class FakeAudio {
  static latest: FakeAudio | null = null;

  src: string;
  playbackRate = 1;
  preservesPitch = false;
  duration = NaN;
  currentTime = 0;
  ontimeupdate: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  pause = vi.fn();
  play = vi.fn(async () => {});

  constructor(src: string) {
    this.src = src;
    FakeAudio.latest = this;
  }
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("Speaker lifecycle", () => {
  beforeEach(() => {
    FakeAudio.latest = null;
    vi.restoreAllMocks();
    vi.stubGlobal("Audio", FakeAudio);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:voice-test");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  it("follows a long audio clip in phrases and ignores timing events from an interrupted clip", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["mp3"]))));
    const speaker = new Speaker();
    const stream = speaker.begin({ followCaptions: true });
    const first = "Which automation should I prototype first?";
    const second = "Would a web or desktop prototype be better?";
    stream.push(first + " " + second);
    const finished = stream.end();
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());
    const clip = FakeAudio.latest!;
    const update = clip.ontimeupdate!;
    expect(speaker.state.caption).toBe(first);
    update();
    expect(speaker.state.caption).toBe(first);
    clip.duration = 8;
    clip.currentTime = 6;
    update();
    expect(speaker.state.caption).toBe(second);
    speaker.stop();
    await finished;
    expect(clip.ontimeupdate).toBeNull();
    clip.currentTime = 0;
    update();
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("tells a stream that something else took the speaker, and only that stream", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["mp3"]))));
    const speaker = new Speaker();
    const first = vi.fn(), second = vi.fn();
    speaker.begin({ onCut: first });
    speaker.begin({ onCut: second });
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 0]);
    speaker.claimExternalVoice(() => {});
    speaker.stop();
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
  });

  it("resumes the same clip and plays the following block only after it ends", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["mp3"]))));
    const speaker = new Speaker();
    const stream = speaker.begin({ messageId: "reply" });
    stream.push("First.");
    stream.push("Next.");
    const finished = stream.end();
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());
    const clip = FakeAudio.latest!;
    speaker.pause();
    expect(clip.pause).toHaveBeenCalledOnce();
    expect(speaker.state).toMatchObject({ status: "paused", messageId: "reply", caption: "First." });
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    speaker.resume();
    expect(clip.play).toHaveBeenCalledTimes(2);
    expect(speaker.state.status).toBe("speaking");
    clip.onended?.();
    await vi.waitFor(() => expect(speaker.state.caption).toBe("Next."));
    expect(FakeAudio.latest).not.toBe(clip);
    speaker.pause();
    speaker.stop();
    speaker.resume();
    await finished;
    expect(speaker.state.status).toBe("idle");
    expect(FakeAudio.latest!.play).toHaveBeenCalledOnce();
  });

  it("ignores an interrupted play attempt but surfaces a failed resume", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["mp3"]))));
    const speaker = new Speaker();
    const stream = speaker.begin({ messageId: "reply" });
    stream.push("Test.");
    const finished = stream.end();
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());
    const clip = FakeAudio.latest!;
    speaker.pause();
    clip.play.mockRejectedValueOnce(new DOMException("Interrupted", "AbortError"));
    speaker.resume();
    speaker.pause();
    speaker.resume();
    await Promise.resolve();
    expect(speaker.state.status).toBe("speaking");
    expect(clip.src).toBe("blob:voice-test");
    speaker.pause();
    clip.play.mockRejectedValueOnce(new Error("Cannot play"));
    speaker.resume();
    await finished;
    expect(speaker.state).toMatchObject({ status: "idle", error: expect.any(String) });
  });

  it("holds the next clip when paused between blocks", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["mp3"]))));
    const speaker = new Speaker();
    const stream = speaker.begin({ messageId: "reply" });
    stream.push("First.");
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());
    const first = FakeAudio.latest!;
    first.onended?.();
    speaker.pause();
    stream.push("Second.");
    const finished = stream.end();
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBe(first));
    expect(FakeAudio.latest!.play).not.toHaveBeenCalled();
    expect(speaker.state.status).toBe("paused");
    speaker.resume();
    expect(FakeAudio.latest!.play).toHaveBeenCalledOnce();
    FakeAudio.latest!.onended?.();
    await finished;
  });

  it("holds a reply whose first sound is still being made", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["mp3"]))));
    const speaker = new Speaker();
    const stream = speaker.begin({ messageId: "reply" });
    speaker.pause();
    speaker.resume();
    expect(speaker.state.status).toBe("preparing");
    speaker.pause();
    stream.push("First.");
    const finished = stream.end();
    await vi.waitFor(() => expect(FakeAudio.latest).not.toBeNull());
    expect(FakeAudio.latest!.play).not.toHaveBeenCalled();
    speaker.resume();
    expect(speaker.state).toMatchObject({ status: "speaking", caption: "First." });
    expect(FakeAudio.latest!.play).toHaveBeenCalledOnce();
    FakeAudio.latest!.onended?.();
    await finished;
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
    let sourceAtFailure: string | undefined;
    speaker.subscribe(snapshot => {
      if (snapshot.error) sourceAtFailure = audio.src;
    });

    stream.fail("splitter unavailable");
    await stream.end();

    expect(sourceAtFailure).toBe("");
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.onended).toBeNull();
    expect(audio.onerror).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:voice-test");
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

    expect(audio.src).toBe("blob:voice-test");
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
    FakeAudio.latest = null;
    vi.restoreAllMocks();
    vi.stubGlobal("Audio", FakeAudio);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:voice-test");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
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
  let playedUrls: string[] = [];
  let peakSynthesis = 0;

  const clip = () => new Response(new Blob(["mp3"]), { status: 200 });

  beforeEach(() => {
    FakeAudio.latest = null;
    gates = [];
    synthOrder = [];
    playedUrls = [];
    peakSynthesis = 0;
    vi.restoreAllMocks();
    vi.stubGlobal("Audio", FakeAudio);
    let urlCount = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      urlCount += 1;
      const url = `blob:block-${urlCount}`;
      playedUrls.push(url);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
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
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1"]));
    expect(synthOrder).toEqual(["B0", "B1", "B2"]);

    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2", "B3"]));

    gates[1]!.respond(clip());
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1", "blob:block-2"]));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2", "B3", "B4"]));

    gates[2]!.respond(clip());
    await vi.waitFor(() => expect(playedUrls).toHaveLength(3));
    FakeAudio.latest!.onended?.();
    gates[3]!.respond(clip());
    await vi.waitFor(() => expect(playedUrls).toHaveLength(4));
    FakeAudio.latest!.onended?.();
    gates[4]!.respond(clip());
    await vi.waitFor(() => expect(playedUrls).toHaveLength(5));
    FakeAudio.latest!.onended?.();
    await speaking;

    expect(peakSynthesis).toBe(3);
    expect(playedUrls).toEqual([
      "blob:block-1",
      "blob:block-2",
      "blob:block-3",
      "blob:block-4",
      "blob:block-5",
    ]);
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("synthesizes blocks j+1 and j+2 while block j is still playing", async () => {
    installTts(["B0", "B1", "B2", "B3"]);
    const speaker = new Speaker();
    const speaking = speaker.speak("four blocks");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2"]));

    gates[0]!.respond(clip());
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1"]));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2", "B3"]));
    gates[1]!.respond(clip());
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1", "blob:block-2"]));

    expect(gates[2]!.settled).toBe(false);
    expect(gates[3]!.settled).toBe(false);

    gates[2]!.respond(clip());
    gates[3]!.respond(clip());
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(playedUrls).toHaveLength(3));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(playedUrls).toHaveLength(4));
    FakeAudio.latest!.onended?.();
    await speaking;

    expect(speaker.state).toEqual({ status: "idle" });
    expect(playedUrls).toEqual(["blob:block-1", "blob:block-2", "blob:block-3", "blob:block-4"]);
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
    expect(playedUrls).toEqual([]);

    gates[0]!.respond(clip());
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1"]));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1", "blob:block-2"]));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1", "blob:block-2", "blob:block-3"]));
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
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1"]));

    stream.push("B1");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1"]));

    gates[1]!.respond(clip());
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1", "blob:block-2"]));
    const ending = stream.end();
    FakeAudio.latest!.onended?.();
    await ending;

    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("says when an open stream has played everything pushed so far, and again after more", async () => {
    installTts([]);
    const speaker = new Speaker();
    const onDrained = vi.fn();
    const stream = speaker.begin({ botId: "bot", onDrained });
    stream.push("B0");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0"]));
    gates[0]!.respond(clip());
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1"]));
    expect(onDrained).not.toHaveBeenCalled();
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(onDrained).toHaveBeenCalledTimes(1));
    stream.push("B1");
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1"]));
    gates[1]!.respond(clip());
    await vi.waitFor(() => expect(playedUrls).toHaveLength(2));
    FakeAudio.latest!.onended?.();
    await vi.waitFor(() => expect(onDrained).toHaveBeenCalledTimes(2));
    await stream.end();
    expect(onDrained).toHaveBeenCalledTimes(2);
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
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1"]));
    expect(speaker.state).toEqual({ status: "speaking", caption: "B0" });

    FakeAudio.latest!.onended?.();
    await expect(speaking).resolves.toBeUndefined();
    expect(speaker.state).toEqual({ status: "idle", error: "voice exploded" });
    expect(playedUrls).toEqual(["blob:block-1"]);
  });

  it("aborts the prefetched syntheses left in flight when a block fails to render", async () => {
    installTts(["B0", "B1", "B2"]);
    const speaker = new Speaker();
    const onError = vi.fn();
    const speaking = speaker.speak("fails on the first block", { onError });
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2"]));

    gates[0]!.respond(
      new Response(JSON.stringify({ error: "voice exploded" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(speaking).resolves.toBeUndefined();

    expect(speaker.state).toEqual({ status: "idle", error: "voice exploded" });
    expect(onError).toHaveBeenCalledExactlyOnceWith(speaker.state.error);
    expect(gates[1]!.signal?.aborted).toBe(true);
    expect(gates[2]!.signal?.aborted).toBe(true);
    expect(playedUrls).toEqual([]);
  });

  it("aborts the prefetched syntheses left in flight when playback fails", async () => {
    installTts(["B0", "B1", "B2"]);
    const speaker = new Speaker();
    const onError = vi.fn();
    const speaking = speaker.speak("fails to play", { onError });
    await vi.waitFor(() => expect(synthOrder).toEqual(["B0", "B1", "B2"]));

    gates[0]!.respond(clip());
    await vi.waitFor(() => expect(playedUrls).toEqual(["blob:block-1"]));
    FakeAudio.latest!.onerror?.();
    await expect(speaking).resolves.toBeUndefined();

    expect(speaker.state).toEqual({ status: "idle", error: "The generated voice clip couldn't be played." });
    expect(onError).toHaveBeenCalledExactlyOnceWith(speaker.state.error);
    expect(gates[1]!.signal?.aborted).toBe(true);
    expect(gates[2]!.signal?.aborted).toBe(true);
    expect(playedUrls).toEqual(["blob:block-1"]);
  });
});

describe("stream identification", () => {
  beforeEach(() => {
    FakeAudio.latest = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.stubGlobal("Audio", FakeAudio);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:voice-test");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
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
    pause: vi.fn(),
    resume: vi.fn(),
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
    onboundary: ((event: { charIndex: number }) => void) | null = null;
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

  it.each(["interrupted", "canceled", "audio-busy"])("handles local speech failure %s", async (error) => {
    const speaker = new Speaker();
    const onError = vi.fn();
    const finished = speaker.speak("Hello.", { onError });
    await vi.waitFor(() => expect(spoken).toHaveLength(1));
    spoken[0]!.onerror?.({ error });
    await finished;
    if (error === "audio-busy") expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    else expect(onError).not.toHaveBeenCalled();
  });

  it("uses local word boundaries to advance meeting captions without splitting synthesis", async () => {
    const speaker = new Speaker();
    const first = "Which repo should I look into first?";
    const second = "The fastest growing one or the most popular one?";
    const finished = speaker.speak(first + " " + second, { followCaptions: true });
    await vi.waitFor(() => expect(spoken).toHaveLength(1));
    const clip = spoken[0]!;
    clip.onstart?.();
    expect(speaker.state.caption).toBe(first);
    clip.onboundary?.({ charIndex: first.length + 1 });
    expect(speaker.state.caption).toBe(second);
    expect(clip.text).toBe(first + " " + second);
    clip.onend?.();
    await finished;
    expect(clip.onboundary).toBeNull();
  });

  it("pauses and resumes the local voice without replacing the utterance", async () => {
    const speaker = new Speaker();
    const finished = speaker.speak("Hello.", { messageId: "reply" });
    await vi.waitFor(() => expect(spoken).toHaveLength(1));
    spoken[0]!.onstart?.();
    speaker.pause();
    expect(synth.pause).toHaveBeenCalledOnce();
    expect(speaker.state.status).toBe("paused");
    speaker.resume();
    expect(synth.resume).toHaveBeenCalledOnce();
    expect(synth.speak).toHaveBeenCalledOnce();
    spoken[0]!.onend?.();
    await finished;
    expect(speaker.state.status).toBe("idle");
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
