import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import { mp3Bytes, wavBytes } from "../testing/audio-fixtures.ts";
import type { Audio } from "../tts/elevenlabs.ts";
import { NoVoiceConfigured } from "../tts/index.ts";
import { createSpeechToolRoutes, generateSpeechForTurn, SPEECH_MAX_PER_TURN, SPEECH_MESSAGES, type SpeechToolDeps } from "./speech-tools.ts";
import { PASS } from "./table.ts";

const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "omb-speech-tools-")));

function setup(options: { personTurn?: boolean; ready?: boolean; audio?: Audio } = {}) {
  const folder = scratch();
  const speak = vi.fn(async (_text: string, _signal: AbortSignal): Promise<Audio> => options.audio ?? { bytes: wavBytes(1.5), mime: "audio/wav" });
  const deps: SpeechToolDeps = {
    personTurn: options.personTurn ?? true,
    voice: options.ready === false ? null : { provider: "Fish Audio", speak },
    turn: "turn-1",
    made: new Map(),
    threadId: "thread",
    folders: async () => ({ roots: [folder], vmWorkspace: null }),
    signal: new AbortController().signal,
    now: () => new Date(2026, 11, 1, 19, 30, 5),
    ffprobe: "omb-no-such-ffprobe",
  };
  const say = (args: Record<string, unknown> = {}) => generateSpeechForTurn({ text: "Meet the owl that keeps your keys.", ...args }, deps);
  return { folder, deps, speak, say };
}

const text = (outcome: { body: { text: string } | { error: string } }) => "text" in outcome.body ? outcome.body.text : outcome.body.error;

describe("generate_speech for a turn", () => {
  it("saves the voice's audio in the working folder, never attached, and answers its length measured from the audio", async () => {
    const t = setup();
    expect(await t.say({ save_as: "audio/b1.wav" })).toEqual({ status: 201, body: { text: "Saved audio/b1.wav (1.50 s), spoken with your Fish Audio voice." } });
    expect(readFileSync(join(t.folder, "audio/b1.wav"))).toEqual(wavBytes(1.5));
    expect(t.speak).toHaveBeenCalledWith("Meet the owl that keeps your keys.", t.deps.signal);
    t.speak.mockResolvedValueOnce({ bytes: mp3Bytes(100), mime: "audio/mpeg" });
    expect(text(await t.say({ save_as: "audio/b2.mp3" }))).toBe("Saved audio/b2.mp3 (2.61 s), spoken with your Fish Audio voice.");
  });

  it("names the file after the audio's real type, and dates it when no save_as is given", async () => {
    const t = setup();
    expect(text(await t.say({ save_as: "audio/b1.mp3" }))).toBe("Saved audio/b1.wav (1.50 s), spoken with your Fish Audio voice.");
    t.speak.mockResolvedValueOnce({ bytes: mp3Bytes(10), mime: "audio/mpeg" });
    expect(text(await t.say())).toMatch(/^Saved audio\/speech-20261201-193005\.mp3 \(0\.26 s\)/);
    expect(readdirSync(join(t.folder, "audio")).sort()).toEqual(["b1.wav", "speech-20261201-193005.mp3"]);
  });

  it("speaks nothing in a turn no person started", async () => {
    const t = setup({ personTurn: false });
    expect(await t.say()).toEqual({ status: 403, body: { error: SPEECH_MESSAGES.notPerson } });
    expect(t.speak).not.toHaveBeenCalled();
  });

  it("points the person to the bot's voice settings when no voice is ready, and says when the thread has no live turn", async () => {
    expect(await setup({ ready: false }).say()).toEqual({ status: 409, body: { error: SPEECH_MESSAGES.notSetUp } });
    const idle = setup();
    idle.deps.turn = null;
    expect(await idle.say()).toEqual({ status: 409, body: { error: SPEECH_MESSAGES.noTurn } });
    expect(idle.speak).not.toHaveBeenCalled();
  });

  it("refuses a save path outside the working folder, or over a file that is there, before speaking", async () => {
    const t = setup();
    const outside = scratch();
    for (const save_as of ["../b1.mp3", join(outside, "b1.mp3")]) {
      expect(await t.say({ save_as })).toEqual({ status: 400, body: { error: "Files can only be saved in your working folder. Pass a path inside it." } });
    }
    mkdirSync(join(t.folder, "audio"));
    writeFileSync(join(t.folder, "audio/b1.mp3"), "kept");
    expect(await t.say({ save_as: "audio/b1.mp3" })).toEqual({ status: 400, body: { error: "audio/b1.mp3 already exists, choose another name." } });
    expect(await t.say({ save_as: "audio/b1.ogg" })).toMatchObject({ status: 400 });
    expect(t.speak).not.toHaveBeenCalled();
    expect(readFileSync(join(t.folder, "audio/b1.mp3"), "utf8")).toBe("kept");
    expect(readdirSync(outside)).toEqual([]);
  });

  it(`stops at ${SPEECH_MAX_PER_TURN} files a turn, counting ones still being spoken, frees a place nothing was spoken for, and starts again next turn`, async () => {
    const t = setup();
    t.deps.made.set("thread", { turn: "turn-1", count: SPEECH_MAX_PER_TURN - 2 });
    t.speak.mockRejectedValueOnce(new NoVoiceConfigured("voice"));
    expect(await t.say({ save_as: "a.wav" })).toEqual({ status: 409, body: { error: "Pick a voice in the agent profile." } });
    const results = await Promise.all([t.say({ save_as: "b.wav" }), t.say({ save_as: "c.wav" }), t.say({ save_as: "d.wav" })]);
    expect(results.map((result) => result.status)).toEqual([201, 201, 429]);
    expect(text(results[2]!)).toBe(SPEECH_MESSAGES.perTurn);
    expect(t.speak).toHaveBeenCalledTimes(3);
    t.deps.turn = "turn-2";
    expect((await t.say({ save_as: "e.wav" })).status).toBe(201);
  });

  it("keeps nothing when the voice answers with audio it cannot save or measure", async () => {
    const ogg = setup({ audio: { bytes: Buffer.from("OggS"), mime: "audio/ogg" } });
    expect(await ogg.say({ save_as: "b1.mp3" })).toEqual({ status: 502, body: { error: "Your Fish Audio voice answered with audio/ogg audio, which cannot be saved as MP3 or WAV." } });
    const broken = setup({ audio: { bytes: Buffer.from("RIFF....WAVEjunk"), mime: "audio/wav" } });
    expect(await broken.say({ save_as: "b1.wav" })).toEqual({ status: 502, body: { error: "Your Fish Audio voice answered with audio whose length could not be read, so nothing was saved." } });
    expect([...readdirSync(ogg.folder), ...readdirSync(broken.folder)]).toEqual([]);
  });

  it.each([{}, { text: " " }, { text: "x".repeat(5001) }, { text: "hi", save_as: 3 }])("rejects a malformed call: %j", async (body) => {
    const t = setup();
    expect((await generateSpeechForTurn(body, t.deps)).status).toBe(400);
    expect(t.speak).not.toHaveBeenCalled();
  });
});

describe("the generate_speech route", () => {
  const ELEVENLABS: AppConfig = { tts: { key: "el-secret", voice: "workspace-voice" } } as AppConfig;

  function route(cfg: AppConfig, bot: { voice?: string; voiceNotes?: boolean }, systemVoices = false) {
    const folder = scratch();
    const speak = vi.fn(async () => ({ bytes: wavBytes(0.5), mime: "audio/wav" }));
    const systemSpeak = vi.fn(async () => ({ bytes: wavBytes(0.75), mime: "audio/wav" as const }));
    const routes = createSpeechToolRoutes({ config: () => cfg, liveTurn: () => "turn-1", speak, systemVoice: { available: () => systemVoices, speak: systemSpeak } });
    const call = async (path = "/api/internal/speech/generate") => {
      let answer: { status: number; body: unknown } | undefined;
      const out = await routes.internal({
        method: "POST", path, res: new ServerResponse(new IncomingMessage(new Socket())),
        json: (_res: ServerResponse, status: number, body: unknown) => { answer = { status, body }; },
        readBody: async () => ({ text: "Hello.", save_as: "hello.wav" }), folders: async () => ({ roots: [folder], vmWorkspace: null }),
        threadId: "thread", requireActive: () => {}, personTurn: true, bot: () => bot,
      });
      return out === PASS ? PASS : answer!;
    };
    return { call, speak, systemSpeak, folder };
  }

  it("speaks with the bot's own voice on the person's provider", async () => {
    const r = route(ELEVENLABS, { voice: "bot-voice" });
    expect(await r.call()).toEqual({ status: 201, body: { text: "Saved hello.wav (0.50 s), spoken with your ElevenLabs voice." } });
    expect(r.speak).toHaveBeenCalledWith(ELEVENLABS, "Hello.", "bot-voice", undefined, expect.any(AbortSignal));
    expect(existsSync(join(r.folder, "hello.wav"))).toBe(true);
  });

  it("speaks with this computer's default voice when no voice is chosen, and refuses only when no voice can speak", async () => {
    const system = route({ tts: { provider: "system" } } as AppConfig, {}, true);
    expect(await system.call()).toEqual({ status: 201, body: { text: "Saved hello.wav (0.75 s), spoken with your system voice." } });
    expect(system.systemSpeak).toHaveBeenCalledWith("Hello.");
    expect(system.speak).not.toHaveBeenCalled();
    const none = route({} as AppConfig, {}, false);
    expect(await none.call()).toEqual({ status: 409, body: { error: SPEECH_MESSAGES.notSetUp } });
    expect([...none.speak.mock.calls, ...none.systemSpeak.mock.calls]).toEqual([]);
  });

  it("speaks with the bot's voice even with its voice notes off: those gate send_voice_note only", async () => {
    const r = route(ELEVENLABS, { voiceNotes: false });
    expect(await r.call()).toMatchObject({ status: 201 });
    expect(r.speak).toHaveBeenCalledWith(ELEVENLABS, "Hello.", undefined, undefined, expect.any(AbortSignal));
  });

  it("leaves other requests to the next route", async () => {
    expect(await route(ELEVENLABS, {}).call("/api/internal/voice-note")).toBe(PASS);
  });
});
