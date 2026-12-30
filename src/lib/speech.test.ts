import { afterEach, describe, expect, it, vi } from "vitest";
import { DEEPSEEK_RECORDING_MAX_MS } from "../../shared/deepseek-voice";
import type { ConfigStatus } from "@/state/store";
import { cacheDesktopCapabilities, initialDesktopCapabilities } from "./desktop";
import { createEndpointer, fishSpeech } from "./fish-speech";
import { t } from "./i18n";
import { chooseMicrophone } from "./microphone";
import { CALL_PAUSE_MS_DEFAULT } from "../../shared/live-call";
import { callSpeechEndFix, callSpeechEndNote, helperBridge, listenKeyId, fishListeningReady, listensHere, missingListenKey, openaiCompatChosen, openaiCompatEffective, openaiCompatSttConfigured, recordsClips, scribeChosen, speechBridge, speechCapabilities } from "./speech";

const withDictation = (dictation: DesktopCapabilities["dictation"]): DesktopCapabilities =>
  ({ ...initialDesktopCapabilities(), dictation });
const FISH = { available: true, engine: "fish-audio", onDevice: false } as const;
const APPLE = { available: true, engine: "apple-speech", onDevice: true } as const;
const WINDOWS = { available: true, engine: "windows-speech", onDevice: true } as const;
const savedFish = { savedKeys: { fishAudioKey: { configured: true } } } as unknown as ConfigStatus;

afterEach(() => {
  vi.unstubAllGlobals();
  cacheDesktopCapabilities(initialDesktopCapabilities());
});

describe("speechBridge", () => {
  it("is the page's own Fish Audio listener where the engine is fish-audio", () => {
    vi.stubGlobal("window", { ogb: { speechStart: vi.fn() } });
    cacheDesktopCapabilities(withDictation(FISH));
    expect(speechBridge(null)).toBe(fishSpeech);
  });

  it("is the desktop app's helper everywhere else", async () => {
    const ogb = { speechStart: vi.fn(async () => 7) };
    vi.stubGlobal("window", { ogb });
    cacheDesktopCapabilities(withDictation(APPLE));
    expect(await speechBridge(null)!.speechStart({ endpointMs: 900 })).toBe(7);
    expect(ogb.speechStart).toHaveBeenCalledWith({ endpointMs: 900 });
  });

  it("stops the desktop app's helper once another microphone is chosen, on a bridge made with System default", async () => {
    const ogb = { speechStart: vi.fn(async () => {}), onSpeechTranscript: vi.fn(() => () => {}), onSpeechEnd: vi.fn(() => () => {}) };
    vi.stubGlobal("window", { ogb });
    cacheDesktopCapabilities(withDictation(APPLE));
    const bridge = speechBridge(null)!;
    const ends: unknown[] = [];
    const off = bridge.onSpeechEnd((info) => ends.push(info));
    chooseMicrophone("usb-mic");
    try {
      await bridge.speechStart({ endpointMs: 900 });
      expect(ogb.speechStart).not.toHaveBeenCalled();
      expect(ends).toEqual([{ code: 1, reason: "microphone-choice", message: t("voice.microphone.helperUnsupported") }]);
    } finally {
      off();
      chooseMicrophone("");
    }
  });

  it("listens through the desktop app's helper again once System default is set, on the same bridge", async () => {
    let helperEnd: ((info: unknown) => void) | undefined;
    const ogb = {
      speechStart: vi.fn(async () => {}),
      onSpeechTranscript: vi.fn(() => () => {}),
      onSpeechEnd: vi.fn((listener: (info: unknown) => void) => {
        helperEnd = listener;
        return () => { helperEnd = undefined; };
      }),
    };
    vi.stubGlobal("window", { ogb });
    cacheDesktopCapabilities(withDictation(APPLE));
    chooseMicrophone("usb-mic");
    try {
      const bridge = speechBridge(null)!;
      const ends: unknown[] = [];
      const off = bridge.onSpeechEnd((info) => ends.push(info));
      await bridge.speechStart({ endpointMs: 900 });
      expect(ogb.speechStart).not.toHaveBeenCalled();
      chooseMicrophone("");
      await bridge.speechStart({ endpointMs: 900 });
      expect(ogb.speechStart).toHaveBeenCalledWith({ endpointMs: 900 });
      helperEnd?.({ code: 0 });
      expect(ends).toEqual([{ code: 1, reason: "microphone-choice", message: t("voice.microphone.helperUnsupported") }, { code: 0 }]);
      off();
      expect(helperEnd).toBeUndefined();
    } finally {
      chooseMicrophone("");
    }
  });

  it("stops the desktop app's helper before it listens while another microphone is chosen", async () => {
    const ogb = { speechStart: vi.fn(), onSpeechTranscript: vi.fn(() => () => {}), onSpeechEnd: vi.fn(() => () => {}) };
    vi.stubGlobal("window", { ogb });
    cacheDesktopCapabilities(withDictation(APPLE));
    chooseMicrophone("usb-mic");
    try {
      const bridge = speechBridge(null);
      expect(bridge).not.toBe(ogb);
      const ends: unknown[] = [];
      const off = bridge!.onSpeechEnd((info) => ends.push(info));
      await bridge!.speechStart();
      off();
      await bridge!.speechStart();
      expect(ogb.speechStart).not.toHaveBeenCalled();
      expect(ends).toEqual([{ code: 1, reason: "microphone-choice", message: t("voice.microphone.helperUnsupported") }]);
    } finally {
      chooseMicrophone("");
    }
  });

  it("keeps the page's recorder, which can open the chosen microphone", () => {
    vi.stubGlobal("window", { ogb: { speechStart: vi.fn() } });
    cacheDesktopCapabilities(withDictation(FISH));
    chooseMicrophone("usb-mic");
    try {
      expect(speechBridge(null)).toBe(fishSpeech);
    } finally {
      chooseMicrophone("");
    }
  });

  it("uses one recorded clip for dictation only in a secure personal browser with a listening key", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("AudioContext", class {});
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
    vi.stubGlobal("isSecureContext", false);
    expect(speechBridge(savedFish)).toBeUndefined();
    vi.stubGlobal("isSecureContext", true);
    const browser = initialDesktopCapabilities();
    expect(speechCapabilities(browser, savedFish).dictation.available).toBe(true);
    expect(speechBridge(savedFish)).toBe(fishSpeech);
    expect(speechBridge(null)).toBeUndefined();
    expect(speechBridge({ ...savedFish, cloudHome: true })).toBeUndefined();
    expect(speechBridge({ ...savedFish, hostedWorkspace: true })).toBeUndefined();
    vi.stubGlobal("navigator", {});
    expect(speechCapabilities(browser, savedFish).dictation.available).toBe(false);
  });

  it("is nothing in a browser", () => {
    vi.stubGlobal("window", {});
    expect(speechBridge(null)).toBeUndefined();
  });
});

describe("Windows dictation", () => {
  it("listens on the computer through the desktop app's helper when no key is saved", () => {
    const ogb = { speechStart: vi.fn() };
    vi.stubGlobal("window", { ogb });
    cacheDesktopCapabilities(withDictation(WINDOWS));
    expect(missingListenKey(withDictation(WINDOWS), null)).toBeNull();
    expect(listensHere(withDictation(WINDOWS), null)).toBe(true);
    expect(speechBridge(null)).toBe(helperBridge(ogb as never));
    expect(recordsClips(speechBridge(null))).toBe(false);
  });

  it("keeps hearing through a saved Fish Audio key, as before", () => {
    vi.stubGlobal("window", { ogb: { speechStart: vi.fn() } });
    cacheDesktopCapabilities(withDictation(WINDOWS));
    expect(listensHere(withDictation(WINDOWS), savedFish)).toBe(true);
    expect(speechBridge(savedFish)).toBe(fishSpeech);
  });

  it("still asks for the DeepSeek key while DeepSeek is the voice", () => {
    const deepseekVoice = { tts: { provider: "deepseek" } } as unknown as ConfigStatus;
    expect(missingListenKey(withDictation(WINDOWS), deepseekVoice)).toBe("deepseek");
    expect(listensHere(withDictation(WINDOWS), deepseekVoice)).toBe(false);
  });
});

describe("DeepSeek listening", () => {
  const deepseek = { tts: { provider: "deepseek" }, savedKeys: { fishAudioKey: { configured: true } } } as unknown as ConfigStatus;
  const deepseekSaved = { ...deepseek, deepseek: { configured: true } } as unknown as ConfigStatus;

  it("records in the page on the Mac too, instead of the native recognizer, while DeepSeek is the voice", () => {
    const ogb = { speechStart: vi.fn() };
    vi.stubGlobal("window", { ogb });
    cacheDesktopCapabilities(withDictation(APPLE));
    const bridge = speechBridge(deepseekSaved);
    expect(bridge).not.toBe(ogb);
    expect(recordsClips(bridge)).toBe(true);
    expect(speechBridge(savedFish)).toBe(helperBridge(ogb as never));
    expect(recordsClips(helperBridge(ogb as never))).toBe(false);
  });

  it("needs the DeepSeek key, not a Fish key, and still nothing where dictation is unavailable", () => {
    expect(listensHere(withDictation(APPLE), deepseek)).toBe(false);
    expect(missingListenKey(withDictation(APPLE), deepseek)).toBe("deepseek");
    expect(missingListenKey(withDictation(FISH), deepseek)).toBe("deepseek");
    expect(listensHere(withDictation(FISH), deepseekSaved)).toBe(true);
    expect(missingListenKey(withDictation(FISH), null)).toBe("fish");
    expect(listensHere(withDictation({ available: false, engine: "none", onDevice: false }), deepseekSaved)).toBe(false);
    vi.stubGlobal("window", {});
    expect(speechBridge(deepseekSaved)).toBeUndefined();
  });
});

describe("manual recording cap", () => {
  it("ends a DeepSeek clip under 120 seconds even with frame rounding, and leaves the default cap alone", () => {
    const FRAME = 64;
    const framesUntilDone = (maxMs?: number) => {
      const heard = createEndpointer(undefined, FRAME, maxMs);
      let frames = 1;
      while (heard(0.1) !== "done") frames += 1;
      return frames;
    };
    expect(framesUntilDone(DEEPSEEK_RECORDING_MAX_MS) * FRAME).toBeLessThan(120_000);
    expect(framesUntilDone(DEEPSEEK_RECORDING_MAX_MS) * FRAME).toBeGreaterThanOrEqual(DEEPSEEK_RECORDING_MAX_MS);
    expect(framesUntilDone() * FRAME).toBeGreaterThanOrEqual(5 * 60_000);
  });
});

describe("listening readiness", () => {
  it("needs a saved Fish Audio key to listen through Fish Audio", () => {
    expect(fishListeningReady(savedFish)).toBe(true);
    expect(fishListeningReady(null)).toBe(false);
    expect(listensHere(withDictation(FISH), savedFish)).toBe(true);
    expect(listensHere(withDictation(FISH), null)).toBe(false);
  });

  it("listens through the person's own ElevenLabs key, but not the plan's included voice", () => {
    const ownEleven = { savedKeys: { ttsKey: { configured: true } } } as unknown as ConfigStatus;
    const includedEleven = { savedKeys: { ttsKey: { configured: true } }, tts: { included: true } } as unknown as ConfigStatus;
    expect(fishListeningReady(ownEleven)).toBe(true);
    expect(listensHere(withDictation(FISH), ownEleven)).toBe(true);
    expect(fishListeningReady(includedEleven)).toBe(false);
  });

  it("needs no key for the Mac's own recognizer, and nothing where dictation is unavailable", () => {
    expect(listensHere(withDictation(APPLE), null)).toBe(true);
    expect(listensHere(withDictation({ available: false, engine: "none", onDevice: false }), savedFish)).toBe(false);
  });
});

describe("hearing through ElevenLabs Scribe by choice", () => {
  const chosen = { tts: { hearWith: "elevenlabs" }, savedKeys: { ttsKey: { configured: true } } } as unknown as ConfigStatus;

  it("records in the page on the Mac too, over DeepSeek, once the person picks ElevenLabs with their own key", () => {
    const ogb = { speechStart: vi.fn() };
    vi.stubGlobal("window", { ogb });
    cacheDesktopCapabilities(withDictation(APPLE));
    const deepseekToo = { ...chosen, tts: { provider: "deepseek", hearWith: "elevenlabs" } } as unknown as ConfigStatus;
    expect(speechBridge(chosen)).toBe(fishSpeech);
    expect(speechBridge(deepseekToo)).toBe(fishSpeech);
    expect(scribeChosen(deepseekToo)).toBe(true);
    expect(listensHere(withDictation(APPLE), deepseekToo)).toBe(true);
    expect(missingListenKey(withDictation(APPLE), deepseekToo)).toBeNull();
  });

  it("changes nothing without the choice, or with only the plan's included voice", () => {
    const ogb = { speechStart: vi.fn() };
    vi.stubGlobal("window", { ogb });
    cacheDesktopCapabilities(withDictation(APPLE));
    const notChosen = { savedKeys: { ttsKey: { configured: true } } } as unknown as ConfigStatus;
    const included = { ...chosen, tts: { hearWith: "elevenlabs", included: true } } as unknown as ConfigStatus;
    expect(speechBridge(notChosen)).toBe(helperBridge(ogb as never));
    expect(speechBridge(included)).toBe(helperBridge(ogb as never));
    expect(scribeChosen(included)).toBe(false);
  });
});

describe("the default call pause", () => {
  const FRAME = 64;
  const run = (endpoint: number, quietMs: number) => {
    const heard = createEndpointer(endpoint, FRAME);
    for (let i = 0; i < 10; i += 1) heard(0.1);
    let last = heard(0);
    for (let quiet = FRAME; quiet < quietMs; quiet += FRAME) last = heard(0);
    return last;
  };

  it("keeps listening through a short thinking pause in a call", () => {
    expect(CALL_PAUSE_MS_DEFAULT).toBeGreaterThanOrEqual(1_500);
    expect(run(CALL_PAUSE_MS_DEFAULT, 1_200)).toBe("speaking");
  });

  it("still ends the turn once the person has stopped speaking", () => {
    expect(CALL_PAUSE_MS_DEFAULT).toBeLessThanOrEqual(2_500);
    expect(run(CALL_PAUSE_MS_DEFAULT, CALL_PAUSE_MS_DEFAULT + FRAME)).toBe("done");
  });
});

describe("call speech-end note", () => {
  it("tells a call without a recognizer for the language to add a listening key, not to use Windows voice typing", () => {
    const note = t(callSpeechEndNote("speech-language-missing"));
    expect(note).toContain("Fish Audio");
    expect(note).not.toContain("Windows key + H");
    expect(note).not.toBe(t("composer.dictation.failed"));
  });

  it("points a Windows computer with no recognizer a call can use to the Fish Audio key's row, not to the microphone", () => {
    expect(callSpeechEndNote("speech-unavailable")).toBe("call.turns.recognizerMissing");
    expect(t("call.turns.recognizerMissing")).toContain("Settings → AI → Other services");
    for (const reason of ["speech-language-missing", "speech-unavailable"]) expect(callSpeechEndFix(reason), reason).toBe("fishAudio");
    for (const reason of ["helper-start-failed", "helper-exited", "speech-not-authorized", undefined]) expect(callSpeechEndFix(reason), reason).toBeNull();
    expect(listenKeyId("fish")).toBe("fishAudio");
    expect(listenKeyId("deepseek")).toBe("deepseek");
  });

  it("keeps the other helper reasons' notes", () => {
    expect(callSpeechEndNote("helper-build-failed")).toBe("call.turns.helperBuildFailed");
    expect(callSpeechEndNote("dictation-disabled")).toBe("composer.dictation.disabled");
    expect(callSpeechEndNote("speech-not-authorized")).toBe("call.turns.speechNotAuthorized");
    expect(callSpeechEndNote("helper-start-failed")).toBe("composer.dictation.failed");
    expect(callSpeechEndNote(undefined)).toBe("composer.dictation.failed");
  });
});

describe("hearing through an OpenAI-compatible STT server", () => {
  const configured = { tts: { sttBaseUrl: "http://127.0.0.1:5124" } } as unknown as ConfigStatus;
  const chosen = { tts: { hearWith: "openaiCompat", sttBaseUrl: "http://127.0.0.1:5124" } } as unknown as ConfigStatus;

  it("enables server listening with only sttBaseUrl saved (no Fish or ElevenLabs key)", () => {
    expect(openaiCompatSttConfigured(configured)).toBe(true);
    expect(openaiCompatChosen(configured)).toBe(false);
    expect(fishListeningReady(configured)).toBe(true);
    expect(listensHere(withDictation(FISH), configured)).toBe(true);
    expect(missingListenKey(withDictation(FISH), configured)).toBeNull();
  });

  it("records in the page on macOS and overrides Scribe and DeepSeek when hearWith is openaiCompat", () => {
    const ogb = { speechStart: vi.fn() };
    vi.stubGlobal("window", { ogb });
    cacheDesktopCapabilities(withDictation(APPLE));
    const allThree = {
      tts: { provider: "deepseek", hearWith: "openaiCompat", sttBaseUrl: "http://127.0.0.1:5124" },
      savedKeys: { ttsKey: { configured: true } },
    } as unknown as ConfigStatus;
    expect(openaiCompatChosen(allThree)).toBe(true);
    expect(scribeChosen(allThree)).toBe(false);
    expect(speechBridge(chosen)).toBe(fishSpeech);
    expect(speechBridge(allThree)).toBe(fishSpeech);
    expect(listensHere(withDictation(APPLE), allThree)).toBe(true);
    expect(missingListenKey(withDictation(APPLE), allThree)).toBeNull();
  });

  it("does not activate openaiCompat without sttBaseUrl", () => {
    const noUrl = { tts: { hearWith: "openaiCompat" } } as unknown as ConfigStatus;
    expect(openaiCompatSttConfigured(noUrl)).toBe(false);
    expect(openaiCompatChosen(noUrl)).toBe(false);
    expect(fishListeningReady(noUrl)).toBe(false);
  });

  it("honors explicit hearWith=device opt-out so fallback stops using compatible STT", () => {
    const optedOut = { tts: { hearWith: "device", sttBaseUrl: "http://127.0.0.1:5124" } } as unknown as ConfigStatus;
    expect(openaiCompatSttConfigured(optedOut)).toBe(true);
    expect(openaiCompatChosen(optedOut)).toBe(false);
    expect(openaiCompatEffective(optedOut)).toBe(false);
    expect(fishListeningReady(optedOut)).toBe(false);
    expect(listensHere(withDictation(FISH), optedOut)).toBe(false);
    expect(listensHere(withDictation(WINDOWS), optedOut)).toBe(true);
  });
});
