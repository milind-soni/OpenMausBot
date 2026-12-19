// The GPT-Live data channel sends only session.close. Codex's v3 channel also accepts quiet commentary context.
import { useSyncExternalStore } from "react";
import type { LiveCallState, LiveElevenLabsSession, LiveElevenLabsTransport, LiveEndReason, LiveFishTransport, LiveGeminiSession, LiveGeminiTransport, LiveProvider } from "../../shared/wire";
import { api, ApiError } from "@/state/store";
import { openExternalLink } from "./app-links";
import { endCall, startCall } from "./call";
import { desktopCapabilitiesNow } from "./desktop";
import { FishCall, isFishMicDenied, startFishAgentSession, type FishCallHooks, type FishSessionStarter } from "./live-call-fish";
import { startElevenLabsLiveSession } from "./live-call-elevenlabs";
import { startGeminiLiveSession } from "./live-call-gemini";
import { callVoice } from "./live-call-voice";
import { spokenReplyStream } from "./spoken-reply-stream";
import { listenLiveFrames } from "./live-events";
import { t } from "./i18n";
import { chosenMicrophone, chosenMicrophoneMissing, openMicrophone } from "./microphone";

export type LiveMediaPhase = "idle" | "starting" | "live" | "ending" | "ended" | "failed";

export type LiveCallAction = "retry" | "open-in-browser";

export function isLiveCallRunning(phase: LiveMediaPhase): boolean {
  return phase === "starting" || phase === "live" || phase === "ending";
}

export interface LiveMediaState {
  phase: LiveMediaPhase;
  callId: string | null;
  botId: string | null;
  threadId: string | null;
  provider?: LiveProvider;
  startedAt: number | null;
  muted: boolean;
  caption: string;
  heard: string;
  notice: string | null;
  needsKey: boolean;
  busyWith: LiveCallState | null;
  action: LiveCallAction | null;
  hangingUp: boolean;
  /** The notice is the computer refusing the microphone: it comes with Open System Settings. */
  micSettings?: boolean;
  /** The call only hears; the bot's replies are read aloud word for word. */
  verbatim?: boolean;
}

export interface LiveMediaDeps {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  createPeer(): RTCPeerConnection;
  request<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T>;
  playRemote(track: MediaStreamTrack): Promise<void> | void;
  stopRemote(): void;
  iceTimeoutMs: number;
  capabilities(): DesktopCapabilities;
  pageMicrophone(): Promise<"allowed" | "refused" | undefined>;
  openInBrowser(url: string): void;
  startFish: FishSessionStarter;
  startGemini: FishSessionStarter<LiveGeminiSession>;
  startElevenLabs: FishSessionStarter<LiveElevenLabsSession>;
}

const IDLE: LiveMediaState = {
  phase: "idle", callId: null, botId: null, threadId: null, startedAt: null, muted: false,
  caption: "", heard: "", notice: null, needsKey: false, busyWith: null, action: null, hangingUp: false,
};
const CAPTION_CHARS = 240;
const HEARD_CHARS = 160;
const HEARD_CLEAR_MS = 2_500;
const ENDED_NOTICE_MS = 4_000;
const SERVER_CLOSE_GRACE_MS = 3_000;
export const MEDIA_CONNECT_TIMEOUT_MS = 20_000;

class LiveUnsupportedError extends Error {}

let audio: HTMLAudioElement | null = null;
const defaults: LiveMediaDeps = {
  getUserMedia: (constraints) => {
    if (!globalThis.navigator?.mediaDevices?.getUserMedia) return Promise.reject(new LiveUnsupportedError(t("call.live.unsupported")));
    return navigator.mediaDevices.getUserMedia(constraints);
  },
  createPeer: () => {
    if (typeof RTCPeerConnection === "undefined") throw new LiveUnsupportedError(t("call.live.unsupported"));
    return new RTCPeerConnection();
  },
  request: (path, init) => api(path, init),
  playRemote: async (track) => {
    audio ??= Object.assign(document.createElement("audio"), { autoplay: true });
    audio.srcObject = new MediaStream([track]);
    await audio.play();
  },
  stopRemote: () => {
    if (audio) audio.srcObject = null;
  },
  iceTimeoutMs: 10_000,
  capabilities: desktopCapabilitiesNow,
  pageMicrophone: async () => {
    try {
      return (await globalThis.window?.ogb?.permStatus?.())?.pageMic;
    } catch {
      return undefined;
    }
  },
  openInBrowser: (url) => void openExternalLink(url).catch(() => undefined),
  startFish: startFishAgentSession,
  startGemini: startGeminiLiveSession,
  startElevenLabs: startElevenLabsLiveSession,
};
let deps: LiveMediaDeps = defaults;

let state: LiveMediaState = IDLE;
let generation = 0;
let microphone: MediaStream | null = null;
let peer: RTCPeerConnection | null = null;
let channel: RTCDataChannel | null = null;
let fishCall: Pick<FishCall, "setMuted" | "close"> | null = null;
/** A verbatim call's wish and voice: whether to ask for one, and the bot's read-aloud voice that speaks it. */
let verbatimWish: VerbatimWish | null = null;
let fishConnected = false;
let heardTimer: ReturnType<typeof setTimeout> | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let connectTimer: ReturnType<typeof setTimeout> | null = null;
let stopGestureWait: (() => void) | null = null;
let stopCodexProgress: (() => void) | null = null;
let serverCall: LiveCallState | null = null;
let serverAttached = false;
const watchers = new Set<() => void>();

function set(patch: Partial<LiveMediaState>) {
  state = { ...state, ...patch };
  for (const watcher of Array.from(watchers)) watcher();
}

export function liveMedia(): LiveMediaState {
  return state;
}

/** One function for every consumer, so useSyncExternalStore never resubscribes on a render. */
export function subscribeLiveMedia(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

export function useLiveMedia(): LiveMediaState {
  return useSyncExternalStore(subscribeLiveMedia, liveMedia, liveMedia);
}

export function configureLiveMedia(overrides: Partial<LiveMediaDeps>): void {
  deps = { ...defaults, ...overrides };
}

export function resetLiveMedia(): void {
  release();
  generation += 1;
  deps = defaults;
  state = IDLE;
  serverCall = null;
  serverAttached = false;
  verbatimWish = null;
}

export function applyCaption(current: { caption: string; heard: string }, event: { type?: unknown; delta?: unknown }): { caption: string; heard: string } {
  const delta = typeof event.delta === "string" ? event.delta : "";
  if (event.type === "session.output_transcript.delta") return { caption: (current.caption + delta).slice(-CAPTION_CHARS), heard: "" };
  if (event.type === "session.input_transcript.delta") return { caption: current.caption, heard: (current.heard + delta).slice(-HEARD_CHARS) };
  return current;
}

export function endNotice(reason: LiveEndReason | undefined): { text: string; dropped: boolean } {
  switch (reason) {
    case "idle": return { text: t("call.live.endedIdle"), dropped: false };
    case "expired": return { text: t("call.live.endedExpired"), dropped: false };
    case "content": return { text: t("call.live.endedContent"), dropped: false };
    case "deleted": return { text: t("call.live.endedDeleted"), dropped: false };
    case "shutdown": return { text: t("call.live.endedShutdown"), dropped: false };
    case "signed-out": return { text: t("call.live.endedSignedOut"), dropped: false };
    case "remote-hangup":
    case "connection-lost":
    case "sideband-lost":
    case "error": return { text: t("call.live.dropped"), dropped: true };
    default: return { text: t("call.live.ended"), dropped: false };
  }
}

function inWebBrowser(capabilities: DesktopCapabilities): boolean {
  return capabilities.dictation.reasonCode === "desktop-app-required";
}

function micBlocked(capabilities: DesktopCapabilities, pageMic: "allowed" | "refused" | undefined): { notice: string; action: LiveCallAction; micSettings?: true } {
  if (pageMic === "refused" || (pageMic === undefined && capabilities.dictation.reasonCode === "remote-server")) {
    return { notice: t("call.live.micAppRefused"), action: "open-in-browser" };
  }
  return inWebBrowser(capabilities) ? { notice: t("call.live.micBlockedBrowser"), action: "retry" }
    : { notice: t("call.live.micBlocked"), action: "retry", micSettings: true };
}

function liveClient(capabilities: DesktopCapabilities): "desktop" | "web" {
  return inWebBrowser(capabilities) ? "web" : "desktop";
}

/** A Gemini call that only hears, and the bot's read-aloud voice that then speaks it. */
export type VerbatimWish = { voiceId?: string; playbackRate?: number };

/** `provider` is the service Call settings chose; the harness refuses a call that does not match it. `verbatim`: ask for
 * a call that only hears, read aloud in that voice. */
export async function startLiveCall(target: { botId: string; threadId: string; provider?: LiveProvider; verbatim?: VerbatimWish }): Promise<void> {
  if (isLiveCallRunning(state.phase)) return;
  release();
  verbatimWish = target.verbatim ?? null;
  const mine = ++generation;
  serverAttached = false;
  const where = { botId: target.botId, threadId: target.threadId, ...(target.provider ? { provider: target.provider } : {}) };
  set({ ...IDLE, phase: "starting", ...where });
  startCall(target.botId);
  try {
    if (target.provider === "fish" && chosenMicrophone()) throw new LiveUnsupportedError(t("voice.microphone.fishUnsupported"));
    if (target.provider === "fish" || target.provider === "gemini" || target.provider === "elevenlabs") return await startFishCall(target, mine);
    const stream = await openMicrophone((audio) => deps.getUserMedia({ audio }));
    if (mine !== generation) return void stream.getTracks().forEach((track) => track.stop());
    microphone = stream;
    for (const track of stream.getAudioTracks()) track.enabled = !state.muted;
    const connection = deps.createPeer();
    peer = connection;
    connection.ontrack = (event) => {
      if (mine !== generation) return;
      void Promise.resolve(deps.playRemote(event.track)).catch(() => {
        if (mine !== generation) return;
        set({ notice: t("call.live.clickToHear") });
        playOnGesture(mine, event.track);
      });
    };
    connection.onconnectionstatechange = () => {
      if (mine !== generation) return;
      if (connection.connectionState === "connected") stopConnectWait();
      else if (connection.connectionState === "failed") void dropped(t("call.live.dropped"));
    };
    for (const track of stream.getAudioTracks()) connection.addTrack(track, stream);
    // the event channel must exist before the offer is created
    const events = connection.createDataChannel("oai-events");
    channel = events;
    if (target.provider === "codex") stopCodexProgress = listenLiveFrames({
      onFrame: (frame) => {
        if (frame.kind !== "live.codex.progress" || frame.callId !== state.callId || state.phase !== "live" ||
            events.readyState !== "open" || typeof frame.text !== "string") return;
        try {
          events.send(JSON.stringify({
            type: "session.context.append", channel: "commentary", content: [{ type: "input_text", text: frame.text }],
          }));
        } catch {}
      },
    });
    events.onopen = () => {
      if (mine === generation) goLiveWhenReady();
    };
    events.onmessage = (event) => {
      if (mine === generation) onChannelMessage(event.data);
    };
    await connection.setLocalDescription(await connection.createOffer());
    await iceGathered(connection, deps.iceTimeoutMs);
    if (mine !== generation) return;
    const sdp = connection.localDescription?.sdp;
    if (!sdp) throw new Error(t("call.live.noOffer"));
    const result = await deps.request<{ call: LiveCallState; transport: { sdp: string } }>("/api/live/session", {
      method: "POST",
      body: JSON.stringify({ botId: target.botId, threadId: target.threadId, sdp, client: liveClient(deps.capabilities()) }),
      timeoutMs: 35_000,
    });
    if (mine !== generation) {
      void endOnServer(result.call.callId);
      return;
    }
    const seen = serverCall;
    set({ callId: result.call.callId });
    applyServerCall(result.call);
    // The SSE frame can overtake this response; it was ignored then because the id was not known yet.
    if (seen?.callId === result.call.callId) applyServerCall(seen);
    if (mine !== generation) return;
    await connection.setRemoteDescription({ type: "answer", sdp: result.transport.sdp });
    if (mine !== generation) return;
    if (connection.connectionState !== "connected") {
      connectTimer = setTimeout(() => {
        if (mine === generation) void dropped(t("call.live.droppedNoAudio"));
      }, MEDIA_CONNECT_TIMEOUT_MS);
    }
  } catch (error) {
    if (mine !== generation) return;
    const body = error instanceof ApiError ? (error.body as { needsKey?: boolean; activeCall?: LiveCallState } | undefined) : undefined;
    if (state.callId) void endOnServer(state.callId);
    release();
    if (body?.needsKey) return set({ ...IDLE, needsKey: true, ...where });
    if (body?.activeCall) return set({ ...IDLE, phase: "failed", ...where, busyWith: body.activeCall, notice: busyText(body.activeCall) });
    const failed = { ...IDLE, phase: "failed" as const, ...where };
    if (chosenMicrophoneMissing(error)) return set({ ...failed, notice: t("voice.microphone.missing"), action: "retry" });
    if (error instanceof DOMException && error.name === "NotFoundError") return set({ ...failed, notice: t("call.live.micMissing"), action: "retry" });
    if ((error instanceof DOMException && error.name === "NotAllowedError") || isFishMicDenied(error)) {
      const pageMic = await deps.pageMicrophone();
      if (mine !== generation) return;
      return set({ ...failed, ...micBlocked(deps.capabilities(), pageMic) });
    }
    const hopeless = error instanceof LiveUnsupportedError || (error instanceof ApiError && (error.status === 401 || error.status === 403));
    set({ ...failed, action: hopeless ? null : "retry", notice: error instanceof Error ? error.message : String(error) });
  }
}

/** Fish's SDK, or the Gemini or ElevenLabs session here, opens the microphone and plays the agent; the harness follows the call through
 * the relay. */
async function startFishCall(target: { botId: string; threadId: string; provider?: LiveProvider }, mine: number): Promise<void> {
  const wish = target.provider === "gemini" ? verbatimWish : null;
  const verbatim = wish ? { verbatim: true } : {};
  const result = await deps.request<{ call: LiveCallState; transport: LiveFishTransport | LiveGeminiTransport | LiveElevenLabsTransport | { type: "webrtc" } }>("/api/live/session", {
    method: "POST",
    body: JSON.stringify({ botId: target.botId, threadId: target.threadId, client: liveClient(deps.capabilities()), ...verbatim }),
    timeoutMs: 35_000,
  });
  if (mine !== generation) {
    void endOnServer(result.call.callId);
    return;
  }
  const seen = serverCall;
  set({ callId: result.call.callId });
  const transport = result.transport;
  if (transport.type === "webrtc") throw new Error(t("call.live.dropped"));
  // The server picks the provider, which can differ from the one this page last saw.
  if (transport.type === "fish" && chosenMicrophone()) throw new LiveUnsupportedError(t("voice.microphone.fishUnsupported"));
  applyServerCall(result.call);
  if (seen?.callId === result.call.callId) applyServerCall(seen);
  if (mine !== generation) return;
  const hooks: FishCallHooks = {
    request: deps.request,
    connected: () => {
      if (mine !== generation) return;
      fishConnected = true;
      stopConnectWait();
      goLiveWhenReady();
    },
    heard: (text) => {
      if (mine === generation) showHeard(text.slice(-HEARD_CHARS));
    },
    said: (text) => {
      if (mine === generation) set({ caption: text.slice(-CAPTION_CHARS), heard: "" });
    },
    notice: (text) => {
      if (mine === generation && isLiveCallRunning(state.phase)) set({ notice: text });
    },
    ended: () => {
      if (mine !== generation) return;
      // Closing the call drops its queued `ended` report, so the server hears of it here.
      if (state.callId) void endOnServer(state.callId);
      onSessionClosed();
    },
    speak: (text) => {
      if (mine === generation) callVoice.say(text);
    },
    hearing: (on) => {
      if (mine === generation) callVoice.hearingChanged(on);
    },
    now: () => Date.now(),
  };
  const call = transport.type === "gemini" ? new FishCall(transport, hooks, deps.startGemini)
    : transport.type === "elevenlabs" ? new FishCall(transport, hooks, deps.startElevenLabs) : new FishCall(transport, hooks, deps.startFish);
  fishCall = call;
  if (transport.type === "gemini" && transport.verbatim) {
    callVoice.start({ botId: target.botId, threadId: target.threadId, ...wish }, {
      speaking: (on) => call.voiceSpeaking(on),
      interrupted: () => spokenReplyStream.interrupt(target.threadId),
    });
    set({ verbatim: true });
  } else if (wish) {
    set({ notice: t("call.live.verbatimNeedsVoice") });
  }
  // Started only now: the SDK's start includes the microphone prompt, which may take the person a while.
  await call.start();
  if (mine !== generation) return;
  if (state.muted) call.setMuted(true);
  if (!fishConnected) {
    connectTimer = setTimeout(() => {
      if (mine === generation) void dropped(t("call.live.droppedNoAudio"));
    }, MEDIA_CONNECT_TIMEOUT_MS);
  }
}

export async function hangUpLiveCall(): Promise<void> {
  const { callId, phase } = state;
  if (phase === "idle" || phase === "ended" || phase === "failed") return dismissLiveNotice();
  const mine = ++generation;
  set({ phase: "ending", hangingUp: true });
  // Stop capturing now; keep the channel alive until its close command and the end request leave.
  stopCapturing();
  sendClose();
  if (callId) await endOnServer(callId);
  if (mine !== generation) return;
  release();
  set({ ...IDLE });
}

export function setLiveMuted(muted: boolean): void {
  for (const track of microphone?.getAudioTracks() ?? []) track.enabled = !muted;
  fishCall?.setMuted(muted);
  set({ muted });
}

export type LiveCallShortcut = "mute" | "hangUp";

type ChordEvent = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "isComposing" | "defaultPrevented">;

export function liveCallShortcut(event: ChordEvent, isMac: boolean): LiveCallShortcut | null {
  if (event.defaultPrevented || event.isComposing || event.altKey || !event.shiftKey) return null;
  const modifier = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!modifier) return null;
  const key = event.key.toLowerCase();
  return key === "m" ? "mute" : key === "h" ? "hangUp" : null;
}

export function liveCallChord(action: LiveCallShortcut, isMac: boolean): { text: string; aria: string } {
  const letter = action === "mute" ? "M" : "H";
  return isMac ? { text: `⌘⇧${letter}`, aria: `Meta+Shift+${letter}` } : { text: `Ctrl+Shift+${letter}`, aria: `Control+Shift+${letter}` };
}

export function handleLiveCallKey(event: ChordEvent, isMac: boolean): boolean {
  const action = liveCallShortcut(event, isMac);
  if (!action || !isLiveCallRunning(state.phase)) return false;
  if (action === "mute") setLiveMuted(!state.muted);
  else void hangUpLiveCall();
  return true;
}

export function dismissStartPrompt(botId: string): void {
  if (state.needsKey && state.botId === botId) dismissLiveNotice();
}

export function takeLiveCallAction(): void {
  const { action, botId, threadId, phase, provider } = state;
  if (phase !== "failed") return;
  if (action === "retry" && botId && threadId) void startLiveCall({ botId, threadId, provider, ...(verbatimWish ? { verbatim: verbatimWish } : {}) });
  else if (action === "open-in-browser" && globalThis.location?.href) deps.openInBrowser(globalThis.location.href);
}

export function dismissLiveNotice(): void {
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = null;
  if (state.phase === "ended" || state.phase === "failed" || state.needsKey) set({ ...IDLE });
}

export function endSignedOut(): void {
  if (!isLiveCallRunning(state.phase)) return;
  finish(endNotice("signed-out"));
}

export async function checkLiveSignIn(): Promise<void> {
  if (!isLiveCallRunning(state.phase)) return;
  const mine = generation;
  try {
    await deps.request("/api/live/call", { timeoutMs: 8_000 });
  } catch (error) {
    if (mine === generation && error instanceof ApiError && error.status === 401) endSignedOut();
  }
}

export function onLiveStreamConnected(connected: boolean): void {
  if (!connected) void checkLiveSignIn();
}

export function onServerCall(call: LiveCallState | null): void {
  serverCall = call;
  applyServerCall(call);
}

function applyServerCall(call: LiveCallState | null) {
  if (!state.callId) return;
  if (!call) {
    if (state.phase === "starting" || state.phase === "live") finish({ text: t("call.live.ended"), dropped: false });
    return;
  }
  if (call.callId !== state.callId) return;
  if (call.status === "ended") {
    if (call.endReason === "hung-up" && state.hangingUp) endQuietly();
    else finish(endNotice(call.endReason), call.error);
    return;
  }
  if (call.status !== "connecting") serverAttached = true;
  if (call.status === "ending") {
    stopCapturing();
    stopConnectWait();
    if (state.phase !== "ending") set({ phase: "ending" });
    return;
  }
  goLiveWhenReady();
}

function goLiveWhenReady() {
  if (state.phase !== "starting" || !serverAttached || (channel?.readyState !== "open" && !fishConnected)) return;
  set({ phase: "live", startedAt: Date.now() });
}

function endQuietly() {
  release();
  generation += 1;
  set({ ...IDLE });
}

function finish(notice: { text: string; dropped: boolean }, detail?: string) {
  sendClose();
  release();
  generation += 1;
  const { botId, threadId, provider } = state;
  set({
    ...IDLE, phase: notice.dropped ? "failed" : "ended", botId, threadId, ...(provider ? { provider } : {}),
    notice: detail?.trim() || notice.text, action: notice.dropped ? "retry" : null,
  });
  if (!notice.dropped) {
    noticeTimer = setTimeout(dismissLiveNotice, ENDED_NOTICE_MS);
  }
}

async function dropped(text: string) {
  const { callId } = state;
  finish({ text, dropped: true });
  if (callId) await endOnServer(callId);
}

async function endOnServer(callId: string): Promise<void> {
  await deps.request("/api/live/call/end", { method: "POST", body: JSON.stringify({ callId }), timeoutMs: 8_000 }).catch(() => undefined);
}

function onChannelMessage(raw: unknown) {
  let event: { type?: unknown; delta?: unknown };
  try {
    event = JSON.parse(String(raw)) as { type?: unknown; delta?: unknown };
  } catch {
    return;
  }
  if (event.type === "session.closed") return onSessionClosed();
  const next = applyCaption(state, event);
  if (next.caption === state.caption && next.heard === state.heard) return;
  if (event.type === "session.input_transcript.delta") showHeard(next.heard);
  else set(next);
}

function onSessionClosed() {
  stopCapturing();
  stopConnectWait();
  if (!closeTimer) void checkLiveSignIn();
  closeTimer ??= setTimeout(() => finish({ text: t("call.live.ended"), dropped: false }), SERVER_CLOSE_GRACE_MS);
}

function showHeard(heard: string) {
  set({ heard });
  if (heardTimer) clearTimeout(heardTimer);
  heardTimer = setTimeout(() => set({ heard: "" }), HEARD_CLEAR_MS);
}

/** Autoplay was blocked: the next click or key press plays the audio (a user gesture allows play()). */
function playOnGesture(mine: number, track: MediaStreamTrack) {
  const target = globalThis.document;
  if (!target || stopGestureWait) return;
  const retry = () => {
    stopGestureWait?.();
    stopGestureWait = null;
    if (mine !== generation) return;
    void Promise.resolve(deps.playRemote(track)).then(
      () => {
        if (mine === generation && state.notice === t("call.live.clickToHear")) set({ notice: null });
      },
      () => {
        if (mine === generation) playOnGesture(mine, track);
      },
    );
  };
  target.addEventListener("pointerdown", retry, true);
  target.addEventListener("keydown", retry, true);
  stopGestureWait = () => {
    target.removeEventListener("pointerdown", retry, true);
    target.removeEventListener("keydown", retry, true);
  };
}

function stopConnectWait() {
  if (connectTimer) clearTimeout(connectTimer);
  connectTimer = null;
}

function sendClose() {
  if (channel?.readyState === "open") {
    try { channel.send(JSON.stringify({ type: "session.close" })); } catch {}
  }
}

function stopCapturing() {
  microphone?.getTracks().forEach((track) => track.stop());
  microphone = null;
  callVoice.stop();
  fishCall?.close();
  fishCall = null;
  fishConnected = false;
}

function release() {
  for (const timer of [heardTimer, closeTimer, noticeTimer, connectTimer]) if (timer) clearTimeout(timer);
  heardTimer = closeTimer = noticeTimer = connectTimer = null;
  stopGestureWait?.();
  stopGestureWait = null;
  stopCodexProgress?.();
  stopCodexProgress = null;
  stopCapturing();
  try { channel?.close(); } catch {}
  channel = null;
  try { peer?.close(); } catch {}
  peer = null;
  deps.stopRemote();
  if (state.botId) endCall(state.botId);
}

function busyText(call: LiveCallState): string {
  return t(`call.live.busy.${call.client}`);
}

/** Non-trickle ICE: OpenAI takes one offer, so gathering past `timeoutMs` sends the candidates found so far. */
function iceGathered(connection: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (connection.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      connection.removeEventListener("icegatheringstatechange", onState);
      resolve();
    }, timeoutMs);
    function onState() {
      if (connection.iceGatheringState !== "complete") return;
      clearTimeout(timeout);
      connection.removeEventListener("icegatheringstatechange", onState);
      resolve();
    }
    connection.addEventListener("icegatheringstatechange", onState);
  });
}
