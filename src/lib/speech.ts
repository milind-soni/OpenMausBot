import { DEEPSEEK_RECORDING_MAX_MS } from "../../shared/deepseek-voice";
import { keyEntry, savedState, type KeyId } from "@/components/keys/key-catalog";
import type { LocaleKey } from "@/locales";
import type { ConfigStatus } from "@/state/store";
import { desktopCapabilitiesNow } from "./desktop";
import { fishSpeech, type SpeechBridge } from "./fish-speech";
import { t } from "./i18n";
import { chosenMicrophone } from "./microphone";

const deepseekSpeech: SpeechBridge = {
  ...fishSpeech,
  speechStart: (options) => fishSpeech.speechStart({ ...options, maxMs: DEEPSEEK_RECORDING_MAX_MS }),
};

/** DeepSeek voice also hears through DeepSeek, on every computer that can listen at all. */
const deepseekHears = (config: ConfigStatus | null | undefined) => config?.tts?.provider === "deepseek";

/** An OpenAI-compatible speech-to-text server URL is configured. */
export const openaiCompatSttConfigured = (config: ConfigStatus | null | undefined) =>
  Boolean(config?.tts?.sttBaseUrl?.trim());

/** The person chose to be heard through their configured OpenAI-compatible speech-to-text server, on every computer. */
export const openaiCompatChosen = (config: ConfigStatus | null | undefined) =>
  config?.tts?.hearWith === "openaiCompat" && openaiCompatSttConfigured(config);

/** An OpenAI-compatible speech-to-text server is available as a URL-only fallback (not explicitly opted out via "device"). */
export const openaiCompatFallbackActive = (config: ConfigStatus | null | undefined) =>
  openaiCompatSttConfigured(config) && config?.tts?.hearWith !== "device";

/** Whether OpenAI-compatible speech-to-text is the effective server-side hearing provider (explicitly chosen, or URL-only fallback ahead of no higher-priority key). */
export function openaiCompatEffective(config: ConfigStatus | null | undefined): boolean {
  if (openaiCompatChosen(config)) return true;
  if (!openaiCompatFallbackActive(config)) return false;
  if (scribeChosen(config) || deepseekHears(config)) return false;
  if (savedState(keyEntry("fishAudio"), config).configured || ownElevenLabsKey(config)) return false;
  return true;
}

/** The person's own ElevenLabs key is saved (not the plan's included voice). */
export function ownElevenLabsKey(config: ConfigStatus | null | undefined): boolean {
  const eleven = savedState(keyEntry("elevenlabs"), config);
  return eleven.configured && !eleven.included;
}

/** The person chose to be heard through their own ElevenLabs key (Scribe), on every computer, the Mac included. */
export const scribeChosen = (config: ConfigStatus | null | undefined) =>
  !openaiCompatChosen(config) && config?.tts?.hearWith === "elevenlabs" && ownElevenLabsKey(config);

/** Windows hears for free on the computer, until the person saves a key the server can hear with: then that key, as
 * before Windows had its own helper. */
const windowsKeyHears = (capabilities: DesktopCapabilities, config: ConfigStatus | null | undefined) =>
  capabilities.dictation.engine === "windows-speech" && fishListeningReady(config);

export function speechCapabilities(capabilities: DesktopCapabilities, config: ConfigStatus | null | undefined): DesktopCapabilities {
  if (capabilities.dictation.reasonCode !== "desktop-app-required" || globalThis.window?.ogb
    || !config || config.cloudHome || config.team || config.hostedWorkspace
    || !globalThis.isSecureContext || typeof globalThis.AudioContext !== "function"
    || typeof globalThis.navigator?.mediaDevices?.getUserMedia !== "function" || !fishListeningReady(config)) return capabilities;
  return { ...capabilities, dictation: { available: true, engine: "fish-audio", onDevice: false } };
}

/** The page records and the server hears, rather than the desktop app's own helper. */
export const pageRecords = (capabilities: DesktopCapabilities, config: ConfigStatus | null | undefined) =>
  capabilities.dictation.engine === "fish-audio" || windowsKeyHears(capabilities, config);

function serverHears(capabilities: DesktopCapabilities, config: ConfigStatus | null | undefined): boolean {
  return pageRecords(capabilities, config)
    || (capabilities.dictation.available && (openaiCompatChosen(config) || deepseekHears(config) || scribeChosen(config)));
}

type End = Parameters<Parameters<SpeechBridge["onSpeechEnd"]>[0]>[0];
const helperEndListeners = new Set<(info: End) => void>();

/** The desktop app's helper hears only the computer's default microphone, so while another one is chosen it stops
 * before listening rather than hear a different microphone. The choice is read at each start, so a call that keeps
 * this bridge follows a choice made after it began, either way. */
function helperWhileMicChosen(helper: NonNullable<Window["ogb"]>): SpeechBridge {
  return {
    // Not async: the helper's own promise is handed back untouched, so its session number arrives no later.
    speechStart(options) {
      if (!chosenMicrophone()) return helper.speechStart(options);
      const info: End = { code: 1, reason: "microphone-choice", message: t("voice.microphone.helperUnsupported") };
      for (const listener of Array.from(helperEndListeners)) listener(info);
      return Promise.resolve();
    },
    speechStop: async () => helper.speechStop?.(),
    speechFinish: async () => helper.speechFinish?.(),
    onSpeechTranscript: (listener) => helper.onSpeechTranscript(listener),
    onSpeechEnd: (listener) => {
      helperEndListeners.add(listener);
      const off = helper.onSpeechEnd(listener);
      return () => {
        helperEndListeners.delete(listener);
        off();
      };
    },
  };
}

const helperBridges = new WeakMap<NonNullable<Window["ogb"]>, SpeechBridge>();

/** The one bridge to the desktop app's helper, kept per helper so every caller holds the same one. */
export function helperBridge(helper: NonNullable<Window["ogb"]>): SpeechBridge {
  let bridge = helperBridges.get(helper);
  if (!bridge) helperBridges.set(helper, (bridge = helperWhileMicChosen(helper)));
  return bridge;
}

/** The speech bridge this computer listens through: the page's own recorder (heard by the harness through DeepSeek,
 * Fish Audio or ElevenLabs), or the desktop app's helper. */
export function speechBridge(config: ConfigStatus | null | undefined): SpeechBridge | Window["ogb"] {
  const capabilities = speechCapabilities(desktopCapabilitiesNow(), config);
  if (capabilities.dictation.available && openaiCompatChosen(config)) return fishSpeech;
  if (capabilities.dictation.available && scribeChosen(config)) return fishSpeech;
  if (capabilities.dictation.available && deepseekHears(config)) return deepseekSpeech;
  if (pageRecords(capabilities, config)) return fishSpeech;
  const helper = globalThis.window?.ogb;
  return helper?.speechStart ? helperBridge(helper) : helper;
}

/** Whether this bridge is the desktop app's helper. */
export function onHelper(bridge: SpeechBridge | Window["ogb"]): boolean {
  const helper = globalThis.window?.ogb;
  return Boolean(helper?.speechStart) && bridge === helperBridge(helper!);
}

/** The page's recorder hears a clip only at its end, so stopping the mic must finish it. */
export const recordsClips = (bridge: SpeechBridge | Window["ogb"]) => bridge === fishSpeech || bridge === deepseekSpeech;

/** Stops whichever bridge is listening, for a caller that cannot know which one started. */
export function stopListening(): void {
  void fishSpeech.speechStop();
  void globalThis.window?.ogb?.speechStop?.();
}

/** A key the server listens with: DeepSeek while it is the voice; otherwise Fish Audio, or the person's own
 * ElevenLabs key (not the plan's included voice). */
export function fishListeningReady(config: ConfigStatus | null | undefined): boolean {
  if (openaiCompatChosen(config)) return true;
  if (scribeChosen(config)) return true;
  if (deepseekHears(config)) return savedState(keyEntry("deepseek"), config).configured;
  if (savedState(keyEntry("fishAudio"), config).configured) return true;
  if (ownElevenLabsKey(config)) return true;
  return openaiCompatFallbackActive(config);
}

/** The key this computer still needs before the server can hear it, if any. */
export function missingListenKey(capabilities: DesktopCapabilities, config: ConfigStatus | null | undefined): "fish" | "deepseek" | null {
  if (!serverHears(capabilities, config) || fishListeningReady(config)) return null;
  return deepseekHears(config) ? "deepseek" : "fish";
}

/** The keys page row where the key a call still needs is saved. */
export const listenKeyId = (missing: "fish" | "deepseek"): KeyId => (missing === "deepseek" ? "deepseek" : "fishAudio");

/** Whether speech can be heard here: the engine is there and, through the server, so is a saved key. */
export function listensHere(capabilities: DesktopCapabilities, config: ConfigStatus | null | undefined): boolean {
  return capabilities.dictation.available && missingListenKey(capabilities, config) === null;
}

/** The note a call shows when the desktop helper stops listening with an error. A call has no text field, so a
 * missing recognizer points only to a key the server hears with, not to Windows voice typing. */
export function callSpeechEndNote(reason: string | undefined): LocaleKey {
  switch (reason) {
    case "helper-build-failed": return "call.turns.helperBuildFailed";
    case "dictation-disabled": return "composer.dictation.disabled";
    case "speech-not-authorized": return "call.turns.speechNotAuthorized";
    case "speech-language-missing": return "call.turns.languageMissing";
    case "speech-unavailable": return "call.turns.recognizerMissing";
    default: return "composer.dictation.failed";
  }
}

/** The key that lets a call hear when this computer's own recognizer cannot: retrying the microphone would not help. */
export function callSpeechEndFix(reason: string | undefined): KeyId | null {
  return reason === "speech-language-missing" || reason === "speech-unavailable" ? listenKeyId("fish") : null;
}
