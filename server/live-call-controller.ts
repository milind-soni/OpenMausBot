// Nothing said on the call is logged; the summary line has counters only.
import { randomUUID } from "node:crypto";
import { spokenConsent } from "../shared/call-consent.ts";
import {
  LIVE_COPY, liveCardKind, liveStepLabel, spokenApprovalPrompt, spokenConnectorPrompt, spokenQuestionPrompt, spokenReviewPrompt, spokenSecretPrompt, spokenSignInPrompt,
} from "../shared/live-approval.ts";
import { botCallVoice, clampAppend, commentaryChunks, geminiLiveVoice, LiveTranscript, SpokenLines } from "../shared/live-call.ts";
import { signInWaits } from "../shared/sign-in-request.ts";
import type { LiveCallRecord, LiveCallState, LiveClient, LiveCodexProgressFrame, LiveElevenLabsTransport, LiveEndReason, LiveFishTransport, LiveGeminiTransport, LiveProvider } from "../shared/wire.ts";
import { FISH_AGENT_VOICE } from "./live-fish.ts";
import { UPDATE_LEAD, VERBATIM_COPY } from "./live-call-copy.ts";
import { LIVE_NEEDS_KEY, liveAuthHeaders, liveCallSummaryLine, liveProviderName, LiveSessionError, liveVoice, spokenHangUp, type LiveEndpoint } from "./live-call.ts";
import { LIVE_CODEX_REFUSAL, LIVE_CUSTOM_REFUSAL } from "./live-access.ts";
import { scrubHeldSecrets } from "./redact.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { Message, StoreChange } from "./store.ts";

export const DELEGATION_SETTLE_MS = 700;
export const CONSENT_SETTLE_MS = 1_200;
export const PROGRESS_INTERVAL_MS = 4_000;
export const ATTACH_TIMEOUT_MS = 10_000;
/** Fish's client asks for the microphone only after the session exists, so its first report can wait on a permission prompt. */
export const FISH_ATTACH_TIMEOUT_MS = 25_000;
export const CLOSE_TIMEOUT_MS = 5_000;
export const IDLE_CHECK_MS = 15_000;
export const STATUS_INTERVAL_MS = 30_000;
/** Time for the voice to say goodbye before a call the person asked to end is closed. */
export const GOODBYE_MS = 4_000;
/** An update the bot posts by itself waits until the person has said nothing for this long. */
export const UPDATE_QUIET_MS = 1_500;
const SOCKET_OPEN = 1;
const MAX_ERRORS = 5;
const MAX_REVOKED_DEVICES = 200;
/** GPT-Live's own delegation of a spoken yes/no may land this far past the decision on the session timeline. */
const DECISION_ECHO_MS = 3_000;

export interface LiveSocket {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type LiveActivity = "idle" | "working" | "waiting";
export type LiveSessionAnswer = { sessionId: string; sdp: string; socket?: LiveSocket } | { sessionId: string; fish: LiveFishTransport } | { sessionId: string; gemini: LiveGeminiTransport }
  | { sessionId: string; elevenlabs: LiveElevenLabsTransport };
export type LiveCallStarted =
  | { call: LiveCallState; sdp: string; fish?: undefined; gemini?: undefined; elevenlabs?: undefined }
  | { call: LiveCallState; sdp?: undefined; fish: LiveFishTransport; gemini?: undefined; elevenlabs?: undefined }
  | { call: LiveCallState; sdp?: undefined; fish?: undefined; gemini: LiveGeminiTransport; elevenlabs?: undefined }
  | { call: LiveCallState; sdp?: undefined; fish?: undefined; gemini?: undefined; elevenlabs: LiveElevenLabsTransport };
export const LIVE_FISH_NEEDS_APP = "Live calls through Fish Audio work in the desktop app or a web browser, not in the phone app yet.";
/** The relayed sessions a phone app can run itself, as it names them when it starts a call. */
export type LiveRelayClient = "gemini";
export const LIVE_GEMINI_NEEDS_APP = "Live calls through Gemini work in the desktop app or a web browser, not in the phone app yet.";
export const LIVE_ELEVENLABS_NEEDS_APP = "Live calls through ElevenLabs work in the desktop app or a web browser, not in the phone app yet.";

/** Fish Audio, Gemini and ElevenLabs calls are relayed: the client holds the provider's session and reports what it heard. */
export function relayedProvider(provider: LiveProvider | undefined): "fish" | "gemini" | "elevenlabs" | null {
  return provider === "fish" || provider === "gemini" || provider === "elevenlabs" ? provider : null;
}
export type LiveSendResult = { kind: "started" | "steered"; messageId: string } | { kind: "queued"; queueId: string };
export type LiveRespondResult = { ok: true } | { ok: false; error: string };

export interface LiveCallDeps {
  store: { onChange(listener: (change: StoreChange) => void): () => void };
  send(input: { auth: RequestAuth; botId: string; threadId: string; text: string; callId: string }): Promise<LiveSendResult>;
  respond(input: { auth: RequestAuth; threadId: string; requestId: string; behavior: "allow" | "deny" | "answer"; message?: string; callId?: string }): Promise<LiveRespondResult>;
  queued(botId: string, threadId: string, queueId: string): boolean;
  signedIn?(auth: RequestAuth): boolean;
  personKey?(auth: RequestAuth): string | undefined;
  activity(botId: string, threadId: string): LiveActivity;
  broadcast(frame: { kind: "live.call"; botId: string; threadId: string; call: LiveCallState | null }): void;
  codexProgress?(frame: LiveCodexProgressFrame): void;
  /** `endpoint` null, or a `setupProblem`, refuses the call with that message (409). */
  /** `verbatim`: a call whose client asks for it only hears, and the bot's replies are spoken by the client. */
  settings(botId?: string): { key: string; endpoint: LiveEndpoint | null; setupProblem?: string | null; provider?: LiveProvider; voice: string; geminiVoice?: string; readTypedReplies: boolean; idleMinutes: number; standby?: boolean; standbyIdleSeconds?: number; verbatim?: boolean };
  /** The called bot's own Live call voice, used over the app's when it is the call provider's. */
  botVoice?(botId: string): string | undefined;
  /** Why this caller may not hold a call through Azure OpenAI; null when they may. Required, so no wiring can leave it out. */
  azureRefusal(auth: RequestAuth): string | null;
  codexRefusal?(auth: RequestAuth, client: LiveClient): string | null;
  /** The same for the relayed providers, where the harness hears the call only through its client's reports. Required too. */
  fishRefusal(auth: RequestAuth): string | null;
  geminiRefusal(auth: RequestAuth): string | null;
  elevenlabsRefusal(auth: RequestAuth): string | null;
  /** `sdp` is "" on relayed calls, which answer with `fish`, `gemini` or `elevenlabs` instead of an SDP answer. */
  createSession(input: { key: string; endpoint: LiveEndpoint; sdp: string; botId: string; threadId: string; voice: string; standby?: boolean; standbyIdleSeconds?: number; verbatim?: boolean }): Promise<LiveSessionAnswer>;
  openSocket(url: string, key: string, endpoint: LiveEndpoint): LiveSocket;
  attachUrl(sessionId: string, endpoint: LiveEndpoint): string;
  speakable(text: string): string[];
  recordCall?(input: { threadId: string; botName: string; record: LiveCallRecord }): void;
  log(line: string): void;
  now?(): number;
}

export class LiveCallBusyError extends Error {
  readonly call: LiveCallState;
  constructor(call: LiveCallState) {
    super("A Live call is already running.");
    this.call = call;
  }
}

export class LiveCallSignedOutError extends LiveSessionError {
  constructor() {
    super("The sign-in that started this call has ended.", 401);
  }
}

// Node's WebSocket (undici) accepts headers in its second argument.
export const openLiveSocket: LiveCallDeps["openSocket"] = (url, key, endpoint) =>
  new WebSocket(url, { headers: liveAuthHeaders(endpoint.provider, key) } as unknown as string[]) as unknown as LiveSocket;

type AppendKind = "instructions" | "thinking" | "commentary";
type Timer = ReturnType<typeof setTimeout>;

interface OpenCard {
  requestId: string;
  messageId: string;
  submitted: boolean;
}

interface Call {
  state: LiveCallState;
  auth: RequestAuth;
  /** A phone's requests arrive as loopback, so this is what its unpairing ends. */
  device: string | null;
  personKey: string | undefined;
  botName: string;
  key: string;
  endpoint: LiveEndpoint;
  sessionId: string;
  socket: LiveSocket | null;
  attached: boolean;
  /** The call only hears: every utterance goes to the bot, its replies are spoken by the client, and the harness's own
   * words go out as `speech`, exactly as written. */
  verbatim: boolean;
  lastHeardAt: number;
  transcript: LiveTranscript;
  spoken: SpokenLines;
  heardThroughMs: number;
  lastDecision: { throughMs: number; copy: string } | null;
  eventCounter: number;
  activeDelegation: string | null;
  lastProgressAt: number;
  lastActivityAt: number;
  lastActivity: LiveActivity;
  workStartedAt: number | null;
  workSteps: number;
  lastStep: string | null;
  lastStepAt: number;
  lastStatusAt: number;
  approval: OpenCard | null;
  question: OpenCard | null;
  waitingCards: Message[];
  announced: Set<string>;
  pendingCall: Set<string>;
  claimNextTerminal: boolean;
  queuedIds: Set<string>;
  typedTexts: Map<string, string>;
  /** Lines the caller typed during the call, kept after their first answer: a later answer to one is an update. */
  typedLines: Set<string>;
  /** Lines someone or something else put in the call's chat: peer bots, other people, workers, the API. */
  othersLines: Set<string>;
  batches: Map<string, string[]>;
  drainBatch: string[] | null;
  spokenAnswers: Set<string>;
  pendingEnd: LiveEndReason | null;
  /** The person asked to hang up; the voice is saying goodbye before the call closes. */
  goodbye: boolean;
  timers: Set<Timer>;
  consentTimer: Timer | null;
  idleTimer: ReturnType<typeof setInterval> | null;
  unsubscribe: (() => void) | null;
  closeWaiters: Array<() => void>;
  stats: { delegations: number; sentToBot: number; answers: number; approvals: number; notHeard: number; replies: number; updates: number; seconds: number | null; errors: string[] };
}

const CLOSE_REASONS: Record<string, LiveEndReason> = {
  expired: "expired",
  content: "content",
  remote_hangup: "remote-hangup",
  connection_lost: "connection-lost",
};

const MAX_REMEMBERED_LINES = 500;

function remember(lines: Set<string>, id: string): void {
  lines.add(id);
  if (lines.size > MAX_REMEMBERED_LINES) lines.delete(lines.values().next().value!);
}

export class LiveCallController {
  private readonly deps: LiveCallDeps;
  private call: Call | null = null;
  private readonly revokedDevices = new Set<string>();

  constructor(deps: LiveCallDeps) {
    this.deps = deps;
  }

  current(): LiveCallState | null {
    return this.call && this.call.state.status !== "ended" ? { ...this.call.state } : null;
  }

  codexRefusal(auth: RequestAuth, client: LiveClient = "desktop"): string | null {
    return this.deps.codexRefusal ? this.deps.codexRefusal(auth, client) : LIVE_CODEX_REFUSAL;
  }

  async start(input: { auth: RequestAuth; device?: string; botId: string; botName: string; threadId: string; client: LiveClient; sdp?: string; relays?: readonly LiveRelayClient[]; verbatim?: boolean }): Promise<LiveCallStarted> {
    const settings = this.deps.settings(input.botId);
    if (settings.provider === "codex" || settings.endpoint?.provider === "codex") {
      const refusal = this.codexRefusal(input.auth, input.client);
      if (refusal) throw new LiveSessionError(refusal, 403);
    }
    // First: someone refused here is not told about a running call, or sent to set Azure or a relayed service up.
    // The chosen relayed service comes before a key's endpoint, so its refusal and its mismatch check apply.
    const relayedChoice = relayedProvider(settings.provider);
    // A custom endpoint is held to Azure's limit (LIVE_DATA_CHANNEL), with its own words.
    const limited = settings.provider === "azure" || settings.endpoint?.provider === "azure" ? "azure"
      : settings.provider === "custom" || settings.endpoint?.provider === "custom" ? "custom"
      : relayedChoice ?? relayedProvider(settings.endpoint?.provider);
    if (limited) {
      const refusal = limited === "azure" ? this.deps.azureRefusal(input.auth) : limited === "custom" ? this.deps.azureRefusal(input.auth) && LIVE_CUSTOM_REFUSAL
        : limited === "fish" ? this.deps.fishRefusal(input.auth)
        : limited === "gemini" ? this.deps.geminiRefusal(input.auth) : this.deps.elevenlabsRefusal(input.auth);
      if (refusal) {
        this.deps.log(`[live] call refused bot=${input.botId} client=${input.client} provider=${limited}`);
        throw new LiveSessionError(refusal, 403);
      }
    }
    const relayed = limited === "azure" || limited === "custom" ? null : limited;
    // A phone app runs a relayed session only when it says it can (`relays`); older phones are sent to the desktop app.
    if (relayed && (input.client === "ios" || input.client === "android") && !(relayed === "gemini" && input.relays?.includes("gemini"))) throw new LiveSessionError(relayed === "fish" ? LIVE_FISH_NEEDS_APP : relayed === "gemini" ? LIVE_GEMINI_NEEDS_APP : LIVE_ELEVENLABS_NEEDS_APP, 400);
    if (!relayed && !input.sdp) throw new LiveSessionError("The call request was not valid.", 400);
    if (this.call && this.call.state.status !== "ended") throw new LiveCallBusyError({ ...this.call.state });
    if (input.device && this.revokedDevices.has(input.device)) throw new LiveCallSignedOutError();
    const key = settings.key.trim();
    const endpoint = settings.endpoint;
    if (settings.setupProblem || !endpoint || (!key && endpoint.provider !== "codex")) throw new LiveSessionError(settings.setupProblem || LIVE_NEEDS_KEY, 409);
    if (relayed !== relayedProvider(endpoint.provider)) throw new LiveSessionError(settings.setupProblem || LIVE_NEEDS_KEY, 409);
    const botVoice = this.deps.botVoice?.(input.botId);
    const voice = endpoint.provider === "codex" ? "juniper" : relayed === "gemini" ? geminiLiveVoice(botCallVoice(botVoice, settings.geminiVoice, true))
      : relayed ? FISH_AGENT_VOICE : liveVoice(botCallVoice(botVoice, settings.voice, false));
    const verbatim = Boolean(input.verbatim && settings.verbatim && endpoint.provider === "gemini" && (input.client === "desktop" || input.client === "web"));
    const call = this.newCall(input, key, endpoint, voice, verbatim);
    // Taken before the first await: a second start in the same tick is refused.
    this.call = call;
    let session: LiveSessionAnswer;
    try {
      session = await this.deps.createSession({ key, endpoint, sdp: relayed ? "" : input.sdp ?? "", botId: input.botId, threadId: input.threadId, voice,
        ...(endpoint.provider === "openai" && settings.standby ? { standby: true, standbyIdleSeconds: settings.standbyIdleSeconds } : {}), ...(verbatim ? { verbatim } : {}) });
    } catch (error) {
      if (this.call === call) this.call = null;
      this.deps.log(`[live] call failed bot=${input.botId} client=${input.client} status=${error instanceof LiveSessionError ? error.status : "error"}`);
      throw error;
    }
    const socket = "socket" in session ? session.socket : undefined;
    if (this.call !== call) {
      if (socket) socket.close();
      else this.closeOrphan(session.sessionId, key, endpoint);
      throw new LiveSessionError("The call was cancelled.", 503);
    }
    try {
      call.sessionId = session.sessionId;
      call.state.startedAt = this.now();
      call.lastActivityAt = this.now();
      call.lastActivity = this.deps.activity(input.botId, input.threadId);
      if (call.lastActivity === "working") this.beginWork(call);
      call.unsubscribe = this.deps.store.onChange((change) => this.onStoreChange(call, change));
      this.deps.log(`[live] call started bot=${input.botId} voice=${voice} client=${input.client}${verbatim ? " verbatim" : ""}`);
      this.emit(call);
      // Set before attach: a sideband that fails at once runs finish, which clears this interval.
      call.idleTimer = setInterval(() => this.guarded(call, () => this.checkIdle(call)), IDLE_CHECK_MS);
      call.idleTimer.unref?.();
      this.attach(call, socket);
    } catch (error) {
      const sidebandOpened = call.socket !== null;
      this.finish(call, "error", "The call could not start.");
      if (!sidebandOpened) {
        if (socket) socket.close();
        else this.closeOrphan(session.sessionId, key, endpoint);
      }
      throw error;
    }
    const state = { ...call.state };
    if ("fish" in session) return { call: state, fish: session.fish };
    if ("gemini" in session) return { call: state, gemini: session.gemini };
    if ("elevenlabs" in session) return { call: state, elevenlabs: session.elevenlabs };
    return { call: state, sdp: session.sdp };
  }

  async end(callId: string): Promise<LiveCallState | null> {
    const call = this.call;
    if (!call || call.state.callId !== callId || call.state.status === "ended") return null;
    await this.hangUp(call, "hung-up");
    return { ...call.state };
  }

  async shutdown(): Promise<void> {
    const call = this.call;
    if (!call || call.state.status === "ended") return;
    this.command(call, { type: "session.close" });
    this.finish(call, "shutdown");
  }

  deviceRevoked(deviceId: string): LiveCallState | null {
    this.revokedDevices.add(deviceId);
    if (this.revokedDevices.size > MAX_REVOKED_DEVICES) this.revokedDevices.delete(this.revokedDevices.values().next().value!);
    const call = this.call;
    if (!call || call.device !== deviceId) return null;
    return this.endSignedOut(call, null, LIVE_COPY.unpaired) ? { ...call.state } : null;
  }

  sessionRevoked(sessionId: string): LiveCallState | null {
    const call = this.call;
    if (!call || call.auth.kind !== "session" || call.auth.session.id !== sessionId) return null;
    return this.endSignedOut(call, null) ? { ...call.state } : null;
  }


  private newCall(input: { auth: RequestAuth; device?: string; botId: string; botName: string; threadId: string; client: LiveClient }, key: string, endpoint: LiveEndpoint, voice: string, verbatim: boolean): Call {
    return {
      state: { callId: randomUUID(), botId: input.botId, threadId: input.threadId, client: input.client, voice, startedAt: this.now(), status: "connecting" },
      auth: input.auth,
      device: input.device ?? null,
      personKey: this.deps.personKey?.(input.auth),
      botName: input.botName,
      key,
      endpoint,
      sessionId: "",
      socket: null,
      attached: false,
      verbatim,
      lastHeardAt: 0,
      transcript: new LiveTranscript(),
      spoken: new SpokenLines(scrubHeldSecrets),
      heardThroughMs: 0,
      lastDecision: null,
      eventCounter: 0,
      activeDelegation: null,
      lastProgressAt: 0,
      lastActivityAt: this.now(),
      lastActivity: "idle",
      workStartedAt: null,
      workSteps: 0,
      lastStep: null,
      lastStepAt: 0,
      lastStatusAt: 0,
      approval: null,
      question: null,
      waitingCards: [],
      announced: new Set(),
      pendingCall: new Set(),
      claimNextTerminal: false,
      queuedIds: new Set(),
      typedTexts: new Map(),
      typedLines: new Set(),
      othersLines: new Set(),
      batches: new Map(),
      drainBatch: null,
      spokenAnswers: new Set(),
      pendingEnd: null,
      goodbye: false,
      timers: new Set(),
      consentTimer: null,
      idleTimer: null,
      unsubscribe: null,
      closeWaiters: [],
      stats: { delegations: 0, sentToBot: 0, answers: 0, approvals: 0, notHeard: 0, replies: 0, updates: 0, seconds: null, errors: [] },
    };
  }

  private attach(call: Call, connected?: LiveSocket): void {
    let socket: LiveSocket;
    try {
      socket = connected ?? this.deps.openSocket(this.deps.attachUrl(call.sessionId, call.endpoint), call.key, call.endpoint);
    } catch {
      this.finish(call, "sideband-lost", `The call could not connect to ${liveProviderName(call.endpoint.provider)}.`);
      return;
    }
    call.socket = socket;
    const attachTimer = this.later(call, () => {
      if (!call.attached) this.finish(call, "sideband-lost", `The call could not connect to ${liveProviderName(call.endpoint.provider)}.`);
    }, relayedProvider(call.endpoint.provider) ? FISH_ATTACH_TIMEOUT_MS : ATTACH_TIMEOUT_MS);
    socket.onopen = () => {
      call.attached = true;
      this.clear(call, attachTimer);
      if (call.state.status === "connecting") {
        call.state.status = "live";
        this.emit(call);
      }
    };
    socket.onmessage = (event) => this.guarded(call, () => this.onSideband(call, event.data));
    // Node's WebSocket reports a refused handshake as an error without a close.
    socket.onerror = () => {
      if (!call.attached) this.finish(call, "sideband-lost", `The call could not connect to ${liveProviderName(call.endpoint.provider)}.`);
    };
    socket.onclose = () => {
      if (call.state.status === "ended") return;
      if (call.pendingEnd) this.finish(call, call.pendingEnd);
      else this.finish(call, "sideband-lost", `The call connection to ${liveProviderName(call.endpoint.provider)} dropped.`);
    };
    if (connected) {
      if (socket.readyState === SOCKET_OPEN) socket.onopen(undefined);
      else socket.onclose(undefined);
    }
  }

  private closeOrphan(sessionId: string, key: string, endpoint: LiveEndpoint): void {
    let socket: LiveSocket;
    try {
      socket = this.deps.openSocket(this.deps.attachUrl(sessionId, endpoint), key, endpoint);
    } catch {
      return;
    }
    const done = () => {
      clearTimeout(timer);
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(1000, "call cancelled"); } catch {}
    };
    const timer = setTimeout(done, ATTACH_TIMEOUT_MS);
    timer.unref?.();
    socket.onopen = () => {
      try { socket.send(JSON.stringify({ type: "session.close", event_id: "omb_cancelled" })); } catch {}
      done();
    };
    socket.onerror = done;
    socket.onclose = () => clearTimeout(timer);
  }

  private hangUp(call: Call, reason: LiveEndReason): Promise<void> {
    if (call.state.status === "ended") return Promise.resolve();
    call.pendingEnd ??= reason;
    const done = new Promise<void>((resolve) => call.closeWaiters.push(resolve));
    if (call.state.status === "ending") return done;
    call.state.status = "ending";
    this.emit(call);
    if (!this.command(call, { type: "session.close" })) this.finish(call, call.pendingEnd);
    else this.later(call, () => this.finish(call, call.pendingEnd ?? reason), CLOSE_TIMEOUT_MS);
    return done;
  }

  private finish(call: Call, reason: LiveEndReason, error?: string): void {
    if (call.state.status === "ended") return;
    call.state.status = "ended";
    call.state.endReason = reason;
    if (error) call.state.error = error;
    for (const timer of call.timers) clearTimeout(timer);
    call.timers.clear();
    if (call.idleTimer) clearInterval(call.idleTimer);
    call.idleTimer = null;
    call.unsubscribe?.();
    call.unsubscribe = null;
    const socket = call.socket;
    call.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(1000, "call ended"); } catch {}
    }
    this.emit(call);
    this.writeRecord(call, reason);
    this.deps.log(liveCallSummaryLine({
      botId: call.state.botId,
      voice: call.state.voice,
      client: call.state.client,
      seconds: call.stats.seconds ?? (this.now() - call.state.startedAt) / 1000,
      delegations: call.stats.delegations,
      sentToBot: call.stats.sentToBot,
      answers: call.stats.answers,
      approvals: call.stats.approvals,
      notHeard: call.stats.notHeard,
      replies: call.stats.replies,
      updates: call.stats.updates,
      end: reason,
      errors: call.stats.errors,
    }));
    if (this.call === call) this.call = null;
    for (const resolve of call.closeWaiters.splice(0)) resolve();
  }

  private writeRecord(call: Call, reason: LiveEndReason): void {
    if (!call.attached || !this.deps.recordCall) return;
    const endedAt = this.now();
    const spoken = call.spoken.list();
    const record: LiveCallRecord = {
      callId: call.state.callId,
      botId: call.state.botId,
      client: call.state.client,
      startedAt: call.state.startedAt,
      endedAt,
      seconds: Math.max(0, Math.round(call.stats.seconds ?? (endedAt - call.state.startedAt) / 1000)),
      endReason: reason,
      ...(spoken.length ? { spoken } : {}),
    };
    try {
      this.deps.recordCall({ threadId: call.state.threadId, botName: call.botName, record });
    } catch {
      this.recordError(call, "record");
    }
  }

  private checkIdle(call: Call): void {
    if (call.state.status !== "live" && call.state.status !== "connecting") return;
    // Talking keeps a call from idling out; it must not keep a signed-out person's call up.
    if (this.deps.signedIn && !this.deps.signedIn(call.auth)) {
      this.endSignedOut(call, null);
      return;
    }
    if (this.deps.activity(call.state.botId, call.state.threadId) === "working") {
      this.touch(call);
      this.maybeStatus(call);
      return;
    }
    const idleMs = this.deps.settings().idleMinutes * 60_000;
    if (this.now() - call.lastActivityAt >= idleMs) void this.hangUp(call, "idle");
  }


  private onSideband(call: Call, raw: unknown): void {
    const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : raw instanceof ArrayBuffer ? Buffer.from(raw).toString("utf8") : "";
    // The sideband mirrors the audio; skip it without parsing megabytes of base64.
    if (!text || text.includes('"session.input_audio.append"') || text.includes('"session.output_audio.delta"')) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (call.state.status === "ended") return;
    switch (event.type) {
      case "session.started":
        if (call.state.status === "connecting") {
          call.state.status = "live";
          this.emit(call);
        }
        return;
      case "session.input_transcript.delta":
        call.transcript.addInput(String(event.delta ?? ""), Number(event.start_ms), Number(event.end_ms));
        call.heardThroughMs = Math.max(call.heardThroughMs, Number(event.end_ms) || 0);
        call.lastHeardAt = this.now();
        this.touch(call);
        if (call.endpoint.provider !== "codex" && call.approval && !call.approval.submitted) this.scheduleConsentCheck(call);
        return;
      case "session.output_transcript.delta":
        call.transcript.addOutput(Number(event.start_ms), Number(event.end_ms));
        call.spoken.add(String(event.delta ?? ""), this.now(), Number(event.start_ms), Number(event.end_ms));
        this.touch(call);
        return;
      case "session.delegation.created": {
        const delegation = event.delegation as { id?: unknown; target?: unknown } | undefined;
        if (delegation?.target !== "client" || typeof delegation.id !== "string") return;
        const id = delegation.id;
        const offset = Number(event.offset_ms) || 0;
        call.stats.delegations += 1;
        this.touch(call);
        this.later(call, () => this.delegate(call, id, offset), DELEGATION_SETTLE_MS);
        return;
      }
      case "session.usage.updated":
      case "session.closed": {
        const seconds = Number((event.usage as { seconds?: unknown } | undefined)?.seconds);
        if (Number.isFinite(seconds)) call.stats.seconds = seconds;
        if (event.type === "session.closed") {
          const reason = CLOSE_REASONS[String(event.reason)] ?? call.pendingEnd ?? "hung-up";
          this.finish(call, reason);
        }
        return;
      }
      case "error": {
        this.recordError(call, String((event.error as { code?: unknown } | undefined)?.code ?? "error"));
        return;
      }
      default:
        return;
    }
  }


  private async delegate(call: Call, id: string, offsetMs: number): Promise<void> {
    if (call.state.status !== "live" || call.goodbye) return;
    const heard = call.transcript.takeRequestParts(offsetMs, call.endpoint.provider === "codex" ? 0 : undefined);
    const said = heard.text;
    // Only the person's own words, never what the voice said back, and all of them: "don't" may be lost in the echo.
    if (spokenHangUp(heard.withoutEcho) && spokenHangUp(said)) {
      call.goodbye = true;
      this.append(call, "instructions", call.verbatim ? VERBATIM_COPY.goodbye : LIVE_COPY.goodbye, id);
      this.later(call, () => this.hangUp(call, "hung-up"), GOODBYE_MS);
      return;
    }
    if (call.approval && !call.approval.submitted) {
      if (call.endpoint.provider === "codex") this.append(call, "commentary", "Answer the approval request in the chat.", id);
      else await this.decide(call, heard.withoutEcho, id, said);
      return;
    }
    const question = call.question;
    if (question && !question.submitted && said) {
      question.submitted = true;
      call.activeDelegation = id;
      call.stats.answers += 1;
      const answer = heard.withoutEcho || said;
      const result = await this.respond(call, { auth: call.auth, threadId: call.state.threadId, requestId: question.requestId, behavior: "answer", message: answer, callId: call.state.callId }, id);
      if (!result || call.goodbye) return;
      if (result.ok) {
        this.append(call, "thinking", LIVE_COPY.answerPassed, id);
      } else if (call.question === question) {
        question.submitted = false;
        this.append(call, "commentary", this.saveFailed(call, result.error), id);
      }
      return;
    }
    const decision = call.lastDecision;
    if (!said && decision && offsetMs <= decision.throughMs + DECISION_ECHO_MS) {
      this.append(call, "thinking", decision.copy, id);
      return;
    }
    if (!said) {
      call.stats.notHeard += 1;
      // A verbatim call sends every utterance, so an empty one is noise, not a request to ask again.
      if (!call.verbatim) this.append(call, "instructions", LIVE_COPY.notHeard, id);
      return;
    }
    call.activeDelegation = id;
    call.stats.sentToBot += 1;
    this.append(call, "thinking", LIVE_COPY.working, id);
    try {
      const result = await this.deps.send({ auth: call.auth, botId: call.state.botId, threadId: call.state.threadId, text: said, callId: call.state.callId });
      if (result.kind === "queued") call.queuedIds.add(result.queueId);
      else if (result.kind === "steered") {
        call.pendingCall.add(result.messageId);
        call.claimNextTerminal = true;
      } else call.pendingCall.add(result.messageId);
    } catch (error) {
      if (error instanceof LiveCallSignedOutError) {
        this.endSignedOut(call, id);
        return;
      }
      const detail = error instanceof Error ? error.message.trim().slice(0, 200) : "";
      this.recordError(call, "send-failed");
      if (call.goodbye) return;
      this.append(call, "commentary", `The request could not be sent to ${call.botName}${detail ? `: ${detail}` : "."}`, id);
    }
  }

  private async decide(call: Call, said: string, delegationId: string | null, heard: string = said): Promise<void> {
    if (call.state.status !== "live" || call.goodbye) return;
    const open = call.approval;
    if (!open || open.submitted) return;
    const decision = spokenConsent(said, "live");
    if (!decision) {
      if (heard.trim()) this.append(call, "instructions", call.verbatim ? VERBATIM_COPY.notClear : LIVE_COPY.notClear, delegationId);
      return;
    }
    call.transcript.consumeAll();
    open.submitted = true;
    call.stats.approvals += 1;
    const copy = decision === "allow" ? LIVE_COPY.granted : LIVE_COPY.denied;
    call.lastDecision = { throughMs: call.heardThroughMs, copy };
    this.append(call, "commentary", copy, delegationId);
    const result = await this.respond(call, {
      auth: call.auth,
      threadId: call.state.threadId,
      requestId: open.requestId,
      behavior: decision,
      message: decision === "deny" ? LIVE_COPY.deniedMessage : undefined,
    }, delegationId);
    if (!result || call.goodbye) return;
    if (!result.ok && call.approval === open) {
      open.submitted = false;
      this.append(call, "commentary", this.saveFailed(call, result.error), delegationId);
    }
  }

  private scheduleConsentCheck(call: Call): void {
    if (call.consentTimer) this.clear(call, call.consentTimer);
    call.consentTimer = this.later(call, () => {
      call.consentTimer = null;
      if (!call.approval || call.approval.submitted) return;
      const pending = call.transcript.pending({ skipEcho: true });
      return spokenConsent(pending, "live") ? this.decide(call, pending, call.activeDelegation) : undefined;
    }, CONSENT_SETTLE_MS);
  }


  private onStoreChange(call: Call, change: StoreChange): void {
    if (call.state.status === "ended") return;
    // Listeners run inside the store's write; do the work after it.
    if (change.type === "thread.deleted" && change.threadId === call.state.threadId) this.soon(call, () => this.hangUp(call, "deleted"));
    else if (change.type === "bot.deleted" && change.botId === call.state.botId) this.soon(call, () => this.hangUp(call, "deleted"));
    else if ((change.type === "message" || change.type === "message.patch") && change.threadId === call.state.threadId) {
      const { type, message } = change;
      this.soon(call, () => this.onMessage(call, type, message));
    } else if (change.type === "bot" && change.botId === call.state.botId) this.soon(call, () => this.onBotChange(call));
  }

  private onBotChange(call: Call): void {
    if (call.state.status === "ended") return;
    const activity = this.deps.activity(call.state.botId, call.state.threadId);
    const was = call.lastActivity;
    call.lastActivity = activity;
    if (activity === "working") this.touch(call);
    if (activity === "working" && (was === "idle" || call.workStartedAt === null)) this.beginWork(call);
    if (activity === "idle") call.workStartedAt = null;
    if (was === "idle" || activity !== "idle" || call.goodbye) return;
    this.forgetUnqueued(call);
    if (call.approval || call.question || call.queuedIds.size) return;
    if (!call.pendingCall.size && !call.claimNextTerminal) return;
    call.pendingCall.clear();
    call.claimNextTerminal = false;
    this.append(call, "commentary", LIVE_COPY.noAnswer);
  }

  private forgetUnqueued(call: Call): void {
    for (const queueId of call.queuedIds) {
      if (!this.deps.queued(call.state.botId, call.state.threadId, queueId)) call.queuedIds.delete(queueId);
    }
  }

  private onMessage(call: Call, type: "message" | "message.patch", message: Message): void {
    if (call.state.status === "ended") return;
    this.touch(call);
    if (type === "message") this.trackDrain(call, message);
    if (message.role === "user") {
      if (type !== "message" || message.kind !== "text") return;
      if (message.via === "call") {
        if (message.queueId) call.queuedIds.delete(message.queueId);
        call.pendingCall.add(message.id);
      } else if (this.typedByCaller(call, message)) {
        call.typedTexts.set(message.id, message.text ?? "");
        remember(call.typedLines, message.id);
      } else if (!this.automatedHere(message)) {
        remember(call.othersLines, message.id);
      }
      return;
    }
    if (call.goodbye) return;
    if (message.kind === "options") {
      this.onCard(call, message);
      return;
    }
    if (message.kind === "connector" || message.kind === "secret" || message.kind === "signin") {
      this.onSetupCard(call, message);
      return;
    }
    if (message.kind === "activity") {
      if (type !== "message" || !message.tool) return;
      if (call.workStartedAt !== null) {
        call.workSteps += 1;
        call.lastStep = liveStepLabel(message.tool);
        call.lastStepAt = this.now();
      }
      if (!this.mayNarrate(call)) return;
      if (message.tool.spoken && this.now() - call.lastProgressAt > PROGRESS_INTERVAL_MS) {
        call.lastProgressAt = this.now();
        this.append(call, "thinking", LIVE_COPY.progress(message.tool.spoken));
      }
      return;
    }
    if (message.kind === "text" && message.turnTerminal && !call.spokenAnswers.has(message.id)) this.onAnswer(call, message);
  }

  /** A check-back, routine or the app itself started a turn here: its answer is the bot's own update. */
  private automatedHere(message: Message): boolean {
    return Boolean(message.automated) && !message.peerAsk && !message.aside && !message.relayed && message.via !== "api";
  }

  private typedByCaller(call: Call, message: Message): boolean {
    if (message.peerAsk || message.aside || message.relayed || message.via === "api" || !message.sendId) return false;
    return message.sender?.id === call.personKey;
  }

  private trackDrain(call: Call, message: Message): void {
    if (message.role !== "user" || message.kind !== "text" || !message.queueId) {
      call.drainBatch = null;
      return;
    }
    call.drainBatch ??= [];
    call.drainBatch.push(message.id);
    call.batches.set(message.id, call.drainBatch);
    if (call.batches.size > 200) call.batches.delete(call.batches.keys().next().value!);
  }

  private onAnswer(call: Call, message: Message): void {
    const request = message.requestMessageId;
    const batch = request === undefined ? [] : call.batches.get(request) ?? [request];
    const forCall = batch.some((id) => call.pendingCall.has(id)) || call.claimNextTerminal || (request === undefined && call.pendingCall.size > 0);
    const typed = !forCall && request !== undefined ? call.typedTexts.get(request) : undefined;
    const settle = () => {
      for (const id of batch) {
        call.pendingCall.delete(id);
        call.typedTexts.delete(id);
        call.batches.delete(id);
      }
    };
    if (call.verbatim) {
      // The client reads every reply in the call's chat aloud as it streams.
      call.spokenAnswers.add(message.id);
      settle();
      if (forCall) {
        if (request === undefined || call.claimNextTerminal) call.pendingCall.clear();
        call.claimNextTerminal = false;
        call.stats.replies += 1;
      }
      return;
    }
    if (!forCall && typed === undefined) {
      // An answer to someone else's line (a peer bot, another person, a worker, the API) is theirs, never read out.
      if (request !== undefined && call.othersLines.has(request)) return;
      if (request !== undefined && call.typedLines.has(request) && !this.deps.settings().readTypedReplies) {
        call.spokenAnswers.add(message.id);
        return;
      }
      this.onUpdate(call, message);
      return;
    }
    if (!forCall && !this.deps.settings().readTypedReplies) {
      // Off means nothing about a typed exchange reaches OpenAI, not even as context.
      settle();
      call.spokenAnswers.add(message.id);
      return;
    }
    const lead = !forCall && typed !== undefined ? [LIVE_COPY.typedAnswerLead(typed)] : [];
    const utterances = this.deps.speakable(message.text ?? "");
    if (!utterances.length) return;
    const chunks = commentaryChunks([...lead, ...utterances]);
    if (!chunks.length) return;
    call.spokenAnswers.add(message.id);
    settle();
    if (forCall) {
      if (request === undefined || call.claimNextTerminal) call.pendingCall.clear();
      call.claimNextTerminal = false;
    }
    call.stats.replies += 1;
    const delegationId = forCall ? call.activeDelegation : null;
    for (const chunk of chunks) this.append(call, "commentary", chunk, delegationId);
  }

  /** A reply nobody on the call asked for: a turn resumed by teammates' results, a check-back, a routine's post. */
  private onUpdate(call: Call, message: Message): void {
    const utterances = this.deps.speakable(message.text ?? "");
    const chunks = utterances.length ? commentaryChunks([UPDATE_LEAD, ...utterances]) : [];
    if (!chunks.length) return;
    call.spokenAnswers.add(message.id);
    call.stats.updates += 1;
    this.whenQuiet(call, () => {
      for (const chunk of chunks) this.append(call, "commentary", chunk, null);
    });
  }

  /** Runs `speak` once the person has paused, so nothing is said over them. */
  private whenQuiet(call: Call, speak: () => void): void {
    const wait = call.lastHeardAt + UPDATE_QUIET_MS - this.now();
    if (wait > 0) {
      this.later(call, () => this.whenQuiet(call, speak), wait);
      return;
    }
    if (call.state.status === "live" && !call.goodbye) speak();
  }

  private saveFailed(call: Call, error: string): string {
    const detail = error.trim().slice(0, 200);
    return call.verbatim ? VERBATIM_COPY.saveFailed(detail) : LIVE_COPY.saveFailed(detail);
  }

  private onCard(call: Call, message: Message): void {
    const card = message.card;
    if (!card?.requestId) return;
    const kind = liveCardKind(card);
    if (!kind) {
      this.onCardSettled(call, card.requestId);
      return;
    }
    if (call.announced.has(card.requestId)) return;
    if ((kind === "approval" || kind === "question") && (call.approval || call.question)) {
      if (!call.waitingCards.some((waiting) => waiting.card?.requestId === card.requestId)) call.waitingCards.push(message);
      return;
    }
    call.announced.add(card.requestId);
    if (kind === "review") {
      this.append(call, "instructions", call.verbatim ? VERBATIM_COPY.review(card) : spokenReviewPrompt(card));
    } else if (kind === "approval") {
      call.approval = { requestId: card.requestId, messageId: message.id, submitted: false };
      call.transcript.consumeAll();
      const prompt = call.endpoint.provider === "codex" ? "The bot needs approval. Review the request in the chat."
        : call.verbatim ? VERBATIM_COPY.permission(card) : LIVE_COPY.permissionRequest(spokenApprovalPrompt(card));
      this.append(call, "instructions", prompt);
    } else {
      call.question = { requestId: card.requestId, messageId: message.id, submitted: false };
      call.transcript.consumeAll();
      this.append(call, "instructions", call.verbatim ? VERBATIM_COPY.question(card) : spokenQuestionPrompt(card));
    }
  }

  /** A credential must never be spoken into the call. */
  private onSetupCard(call: Call, message: Message): void {
    const { connector, secret, signIn } = message;
    const waiting = message.kind === "connector"
      ? Boolean(connector && connector.status !== "connected" && !connector.dismissed && !connector.resumed)
      : message.kind === "signin"
        ? Boolean(signIn && signInWaits(signIn))
        : Boolean(secret && !secret.provided && !secret.dismissed && !secret.superseded && !secret.resumed);
    const key = `${message.kind}:${message.id}`;
    if (!waiting || call.announced.has(key)) return;
    call.announced.add(key);
    const words = call.verbatim
      ? connector ? VERBATIM_COPY.connector(connector.label) : signIn ? VERBATIM_COPY.signIn(signIn.site) : VERBATIM_COPY.secret(secret?.label ?? "")
      : connector ? spokenConnectorPrompt(connector.label) : signIn ? spokenSignInPrompt(signIn.site) : spokenSecretPrompt(secret?.label ?? "");
    this.append(call, "instructions", words);
  }

  private onCardSettled(call: Call, requestId: string): void {
    call.waitingCards = call.waitingCards.filter((waiting) => waiting.card?.requestId !== requestId);
    const open = call.approval?.requestId === requestId ? call.approval : call.question?.requestId === requestId ? call.question : null;
    if (!open) return;
    if (call.approval === open) call.approval = null;
    else call.question = null;
    if (!open.submitted) this.append(call, "thinking", LIVE_COPY.answeredInChat, null);
    const next = call.waitingCards.shift();
    if (next) this.onCard(call, next);
  }


  private beginWork(call: Call): void {
    const now = this.now();
    call.workStartedAt = now;
    call.workSteps = 0;
    call.lastStep = null;
    call.lastStepAt = now;
    call.lastStatusAt = now;
  }

  private maybeStatus(call: Call): void {
    if (call.workStartedAt === null) {
      this.beginWork(call);
      return;
    }
    const now = this.now();
    if (now - call.lastStatusAt < STATUS_INTERVAL_MS) return;
    call.lastStatusAt = now;
    if (!this.mayNarrate(call)) return;
    this.append(call, "thinking", LIVE_COPY.status(now - call.workStartedAt, call.workSteps, call.lastStep, now - call.lastStepAt), null);
  }

  private mayNarrate(call: Call): boolean {
    return this.deps.settings().readTypedReplies || call.pendingCall.size > 0 || call.claimNextTerminal;
  }


  private append(call: Call, kind: AppendKind, content: string, delegationId: string | null = call.activeDelegation): void {
    if (call.verbatim) {
      // Nothing on a verbatim call reads context: a note for a voice model is never said.
      if (kind !== "thinking") this.command(call, { type: "session.speech.append", delegation_id: delegationId, content: clampAppend(content) });
      return;
    }
    if (kind === "thinking" && call.endpoint.provider === "codex") {
      if (call.state.status === "live") this.deps.codexProgress?.({
        kind: "live.codex.progress", callId: call.state.callId,
        text: clampAppend(`For progress questions only. ${scrubHeldSecrets(content)}`),
      });
      return;
    }
    this.command(call, { type: `session.${kind}.append`, delegation_id: delegationId, content: clampAppend(content) });
  }

  private command(call: Call, event: Record<string, unknown>): boolean {
    const socket = call.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN || call.state.status === "ended") return false;
    try {
      socket.send(JSON.stringify({ ...event, event_id: `omb_${++call.eventCounter}` }));
      return true;
    } catch {
      return false;
    }
  }

  private emit(call: Call): void {
    try {
      this.deps.broadcast({ kind: "live.call", botId: call.state.botId, threadId: call.state.threadId, call: { ...call.state } });
    } catch {
      this.recordError(call, "broadcast");
    }
  }

  private touch(call: Call): void {
    call.lastActivityAt = this.now();
  }

  private later(call: Call, fn: () => unknown, ms: number): Timer {
    const timer = setTimeout(() => {
      call.timers.delete(timer);
      this.guarded(call, fn);
    }, ms);
    timer.unref?.();
    call.timers.add(timer);
    return timer;
  }

  private soon(call: Call, fn: () => unknown): void {
    queueMicrotask(() => this.guarded(call, fn));
  }

  /** The server has no unhandled-rejection handler: a relay bug must cost a counter, never the process. */
  private guarded(call: Call, fn: () => unknown): void {
    try {
      const result = fn();
      if (result instanceof Promise) result.catch(() => this.recordError(call, "internal"));
    } catch {
      this.recordError(call, "internal");
    }
  }

  private async respond(call: Call, input: Parameters<LiveCallDeps["respond"]>[0], delegationId: string | null): Promise<LiveRespondResult | null> {
    try {
      return await this.deps.respond(input);
    } catch (error) {
      if (error instanceof LiveCallSignedOutError) {
        this.endSignedOut(call, delegationId);
        return null;
      }
      this.recordError(call, "respond-failed");
      return { ok: false, error: "" };
    }
  }

  private endSignedOut(call: Call, delegationId: string | null, why: string = LIVE_COPY.signedOut): boolean {
    if (call.state.status === "ending" || call.state.status === "ended") return false;
    this.recordError(call, "signed-out");
    this.append(call, "commentary", why, delegationId);
    call.state.error = why;
    void this.hangUp(call, "signed-out");
    return true;
  }

  private recordError(call: Call, code: string): void {
    if (call.stats.errors.length < MAX_ERRORS) call.stats.errors.push(code);
  }

  private clear(call: Call, timer: Timer): void {
    clearTimeout(timer);
    call.timers.delete(timer);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
