// Take turns and dictation where the Mac's speech helper does not exist: the page records the mic, trims silence, and
// the harness sends each clip to Fish Audio. It speaks the same five-method contract as window.ogb's speech bridge.
import { api, ApiError } from "@/state/api";
import { RECORDING_MAX_MS } from "../../shared/ogg-opus";
import { t } from "./i18n";
import { chosenMicrophoneMissing, openMicrophone } from "./microphone";
import { encodeOggOpus } from "./opus-recording";
import { createScreenWake } from "./screen-wake";

/** `maxMs`: the longest one manual recording runs before it is heard; call turns keep their own cap. */
type StartOptions = { endpointMs?: number; maxMs?: number };
export type SpeechBridge = Required<
  Pick<NonNullable<Window["ogb"]>, "speechStop" | "speechFinish" | "onSpeechTranscript" | "onSpeechEnd">
> & { speechStart(options?: StartOptions): Promise<void> };
type Line = Parameters<Parameters<SpeechBridge["onSpeechTranscript"]>[0]>[0];
type End = Parameters<Parameters<SpeechBridge["onSpeechEnd"]>[0]>[0];

export const SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 1024;
const FRAME_MS = (FRAME_SAMPLES / SAMPLE_RATE) * 1000;
const SPEECH_RMS = 0.015;
const SPEECH_FRAMES = 3;
const LEAD_MS = 400;
const TAIL_MS = 400;
const CALL_TURN_MAX_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 70_000;

export function rms(frame: Float32Array): number {
  let sum = 0;
  for (const sample of frame) sum += sample * sample;
  return Math.sqrt(sum / (frame.length || 1));
}

export type Heard = "waiting" | "speaking" | "done" | "empty";

/** `endpointMs` set: quiet that long after speech ends the turn. Unset: only the cap ends it. */
export function createEndpointer(endpointMs: number | undefined, frameMs = FRAME_MS, manualMaxMs = RECORDING_MAX_MS) {
  const cap = endpointMs === undefined ? manualMaxMs : CALL_TURN_MAX_MS;
  let loud = 0;
  let quiet = 0;
  let elapsed = 0;
  let spoke = false;
  return (level: number): Heard => {
    elapsed += frameMs;
    if (level > SPEECH_RMS) {
      loud += 1;
      quiet = 0;
      if (loud >= SPEECH_FRAMES) spoke = true;
    } else {
      loud = 0;
      if (spoke) quiet += frameMs;
    }
    if (elapsed >= cap) return spoke ? "done" : "empty";
    if (endpointMs !== undefined && spoke && quiet >= endpointMs) return "done";
    return spoke ? "speaking" : "waiting";
  };
}

/** Keeps the last LEAD_MS before speech starts and, once it does, everything up to a short tail after the last loud frame. */
export function createClip(frameMs = FRAME_MS) {
  const lead = Math.ceil(LEAD_MS / frameMs) + SPEECH_FRAMES;
  const tail = Math.ceil(TAIL_MS / frameMs);
  let frames: Float32Array[] = [];
  let spoke = false;
  let lastLoud = -1;
  return {
    push(frame: Float32Array, level: number, heard: Heard) {
      frames.push(frame);
      if (!spoke && heard === "waiting" && frames.length > lead) frames = frames.slice(-lead);
      if (heard !== "waiting") spoke = true;
      if (level > SPEECH_RMS) lastLoud = frames.length - 1;
    },
    get spoke() {
      return spoke;
    },
    frames: () => (spoke ? frames.slice(0, lastLoud + 1 + tail) : []),
  };
}

export function encodeWav(frames: Float32Array[], rate = SAMPLE_RATE): Uint8Array<ArrayBuffer> {
  const samples = frames.reduce((n, frame) => n + frame.length, 0);
  const out = new DataView(new ArrayBuffer(44 + samples * 2));
  const text = (at: number, value: string) => [...value].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  out.setUint32(4, 36 + samples * 2, true);
  text(8, "WAVEfmt ");
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  text(36, "data");
  out.setUint32(40, samples * 2, true);
  let at = 44;
  for (const frame of frames) {
    for (const sample of frame) {
      const clamped = Math.max(-1, Math.min(1, sample));
      out.setInt16(at, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
      at += 2;
    }
  }
  return new Uint8Array(out.buffer);
}

type Mic = { stream: MediaStream; context: AudioContext; source: MediaStreamAudioSourceNode; processor: ScriptProcessorNode };
type Session =
  | { phase: "idle" }
  | { phase: "opening" }
  | { phase: "listening"; mic: Mic; clip: ReturnType<typeof createClip> }
  | { phase: "transcribing"; abort: AbortController };

const transcriptListeners = new Set<(line: Line) => void>();
const endListeners = new Set<(info: End) => void>();
// Every start, stop and finish bumps this, so a late mic grant or upload can never speak for the next session.
let generation = 0;
let session: Session = { phase: "idle" };
// A phone that locks itself mid-recording stops the microphone and loses the clip, so the screen stays awake while it listens.
const screenWake = createScreenWake();

const levelListeners = new Set<(rms: number) => void>();

/** Each recorded frame's loudness (RMS, 0 to 1) while the page's recorder listens, about every 64 ms. */
export function onSpeechLevel(cb: (rms: number) => void): () => void {
  levelListeners.add(cb);
  return () => levelListeners.delete(cb);
}

const emitTranscript = (line: Line) => Array.from(transcriptListeners).forEach((fn) => fn(line));
const emitEnd = (info: End) => Array.from(endListeners).forEach((fn) => fn(info));
const completed = (): End => ({ code: 0, reason: "completed" });

function release(mic: Mic) {
  mic.processor.onaudioprocess = null;
  mic.source.disconnect();
  mic.processor.disconnect();
  for (const track of mic.stream.getTracks()) track.stop();
  void mic.context.close().catch(() => {});
}

function teardown() {
  generation += 1;
  if (session.phase === "listening") release(session.mic);
  if (session.phase === "transcribing") session.abort.abort();
  session = { phase: "idle" };
  screenWake.release();
}

function micFailure(error: unknown): End {
  const name = (error as { name?: string } | null)?.name;
  if (chosenMicrophoneMissing(error)) return { code: 1, reason: "microphone-missing", message: t("voice.microphone.missing") };
  if (name === "NotAllowedError") return { code: 1, reason: "microphone-blocked", message: t("call.live.micBlocked") };
  if (name === "NotFoundError") return { code: 1, reason: "microphone-missing", message: t("call.live.micMissing") };
  return { code: 1, reason: "microphone-failed" };
}

const transcribe = (body: Uint8Array<ArrayBuffer>, type: "audio/ogg" | "audio/wav", signal: AbortSignal) =>
  api<{ text?: string }>("/api/tts/transcribe", { method: "POST", body, headers: { "content-type": type }, signal, timeoutMs: UPLOAD_TIMEOUT_MS });

/** What a server answers to a compressed recording it cannot read, and a server older than Ogg Opus to any. */
const NOT_COMPRESSED = ["invalid_ogg_opus", "content-type must be audio/wav"];
const refusedCompressed = (error: unknown) =>
  error instanceof ApiError && error.status === 400 && NOT_COMPRESSED.includes(String(error.body?.error));

/** Compressed where the browser can and the server takes it, else as WAV. */
async function transcribeSmallest(frames: Float32Array[], signal: AbortSignal) {
  const compressed = await encodeOggOpus(frames, SAMPLE_RATE);
  signal.throwIfAborted();
  if (compressed) {
    try {
      return await transcribe(compressed, "audio/ogg", signal);
    } catch (error) {
      if (!refusedCompressed(error)) throw error;
      signal.throwIfAborted();
    }
  }
  return transcribe(encodeWav(frames), "audio/wav", signal);
}

async function upload(gen: number, frames: Float32Array[], abort: AbortController) {
  try {
    const { text } = await transcribeSmallest(frames, abort.signal);
    if (gen !== generation) return;
    session = { phase: "idle" };
    screenWake.release();
    // An empty final would make a call listen twice: once for it, once for the end.
    if (text?.trim()) emitTranscript({ partial: false, text });
    emitEnd(completed());
  } catch (error) {
    if (gen !== generation) return;
    session = { phase: "idle" };
    screenWake.release();
    emitEnd({ code: 1, reason: "transcribe-failed", ...(error instanceof ApiError ? { message: error.message } : {}) });
  }
}

function finishCapture(gen: number) {
  if (gen !== generation || session.phase !== "listening") return;
  const { mic, clip } = session;
  release(mic);
  if (!clip.spoke) {
    session = { phase: "idle" };
    screenWake.release();
    return emitEnd(completed());
  }
  const abort = new AbortController();
  session = { phase: "transcribing", abort };
  void upload(gen, clip.frames(), abort);
}

export const fishSpeech: SpeechBridge = {
  async speechStart(options) {
    teardown();
    const gen = generation;
    session = { phase: "opening" };
    let stream: MediaStream | undefined;
    let mic: Mic;
    try {
      stream = await openMicrophone((audio) => navigator.mediaDevices.getUserMedia({ audio }));
      const context = new AudioContext({ sampleRate: SAMPLE_RATE });
      mic = { stream, context, source: context.createMediaStreamSource(stream), processor: context.createScriptProcessor(FRAME_SAMPLES, 1, 1) };
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      if (gen !== generation) return;
      session = { phase: "idle" };
      return emitEnd(micFailure(error));
    }
    if (gen !== generation) return release(mic);
    const endpointed = options?.endpointMs !== undefined;
    const hear = createEndpointer(options?.endpointMs, FRAME_MS, options?.maxMs);
    const clip = createClip();
    let announced = false;
    mic.processor.onaudioprocess = (event) => {
      if (gen !== generation) return;
      const frame = new Float32Array(event.inputBuffer.getChannelData(0));
      const level = rms(frame);
      for (const fn of Array.from(levelListeners)) fn(level);
      const heard = hear(level);
      if (heard === "empty") return finishCapture(gen);
      clip.push(frame, level, heard);
      if (endpointed && !announced && heard !== "waiting") {
        announced = true;
        emitTranscript({ partial: true, text: "…" });
      }
      if (heard === "done") finishCapture(gen);
    };
    mic.source.connect(mic.processor);
    mic.processor.connect(mic.context.destination);
    void mic.context.resume().catch(() => {});
    session = { phase: "listening", mic, clip };
    screenWake.acquire();
  },
  async speechStop() {
    teardown();
  },
  async speechFinish() {
    if (session.phase === "listening") return finishCapture(generation);
    if (session.phase === "opening") {
      teardown();
      emitEnd(completed());
    }
  },
  onSpeechTranscript(cb) {
    transcriptListeners.add(cb);
    return () => transcriptListeners.delete(cb);
  },
  onSpeechEnd(cb) {
    endListeners.add(cb);
    return () => endListeners.delete(cb);
  },
};
