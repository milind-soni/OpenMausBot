// A Fish Audio or Gemini Live call: the provider's session holds the microphone and the agent's audio; the harness hears
// the call only through what this relays to POST /api/live/relay, and the bot's replies come back the same way.
import type { AgentSession as SdkSession, AgentSessionCallbacks } from "@fishaudio/agent-client";
import type { LiveFishRelayCommand, LiveFishRelayEvent, LiveFishSessionToken } from "../../shared/wire";
import { t } from "./i18n";
import { chosenMicrophone, openMicrophone } from "./microphone";

/** The client tool the Fish agent calls to delegate; set up on the agent as a client tool with `expects_response`. */
export const FISH_DELEGATE_TOOL = "delegate";
export const FISH_UPDATE_PREFIX = "[OpenMausBot]";
/** How long a delegate call waits for the harness's first word on it; later words arrive as updates. */
export const DELEGATE_ANSWER_MS = 8_000;
const CLIENT_TOOL_TIMEOUT_MS = 12_000;
const MAX_EVENTS_PER_POST = 20;
const MAX_TEXT = 2_000;
const RETRY_MS = 1_000;
const MAX_POLL_FAILURES = 5;
/** Words for the agent wait while the person is mid-sentence, but no longer than this if no end of it is heard. */
export const HOLD_WHILE_HEARD_MS = 8_000;

/** The part of `@fishaudio/agent-client` 1.x `AgentSession` a call uses. */
export interface FishAgentSession {
  sendUserMessage(text: string, options?: { audio?: boolean }): void;
  setMicMuted(muted: boolean): Promise<void>;
  end(): Promise<void>;
}

/** What a relayed call's client gets from the harness: the provider's session and the relay's token. */
export type RelaySession = { session_id: string };

export interface FishSessionOptions<S extends RelaySession = LiveFishSessionToken> {
  sessionToken: S;
  /** The session only hears: what the agent says is neither played nor reported, and its tool calls are not run. */
  earsOnly?: boolean;
  clientTools: Record<string, (params: Record<string, unknown>, context: { callId: string }) => Promise<unknown>>;
  clientToolTimeoutMs: number;
  /** Aborted when the call is hung up, which may be before the session has started. */
  signal?: AbortSignal;
  /** Whether the person has muted the call so far, for a microphone handed over during startup. */
  muted?: () => boolean;
  /** Follows the person's mute choices while the chosen microphone is being handed over; returns a stop function. */
  watchMuted?: (listener: (muted: boolean) => void) => () => void;
  callbacks: {
    onConnect(event: { sessionId: string }): void;
    onDisconnect(event: { reason: string }): void;
    onModeChange(mode: string): void;
    onUserTranscript(event: { segmentId: string; text: string; final: boolean }): void;
    onAgentResponseDelta(event: { segmentId: string; text: string }): void;
    onNotice?(text: string | null): void;
    onError(error: { code?: string }): void;
  };
}

export type FishSessionStarter<S extends RelaySession = LiveFishSessionToken> = (options: FishSessionOptions<S>) => Promise<FishAgentSession>;

/** Loaded on the first Fish call only. */
export const startFishAgentSession: FishSessionStarter = async ({ callbacks, signal, muted, watchMuted, ...options }) => {
  const { AgentSession } = await import("@fishaudio/agent-client");
  if (!chosenMicrophone()) return AgentSession.start({ ...options, callbacks: fishCallbacks(callbacks) });
  const { LocalAudioTrack } = await import("livekit-client");
  // The SDK asks for its microphone only as a preference and, when that one is unplugged mid-call, moves to the
  // computer's default. The call opens exactly the chosen one itself; a track it hands over is muted when it ends,
  // never replaced.
  const stream = await openMicrophone((audio) => navigator.mediaDevices.getUserMedia({ audio }));
  const track = stream.getAudioTracks()[0];
  const notifyLost = () => callbacks.onNotice?.(t("voice.microphone.lost"));
  track?.addEventListener("ended", notifyLost, { once: true });
  if (track?.readyState === "ended") notifyLost();
  const release = () => {
    track?.removeEventListener("ended", notifyLost);
    for (const each of stream.getTracks()) each.stop();
  };
  // A hang-up during startup releases the microphone at once; the call ends whatever session still arrives.
  signal?.addEventListener("abort", release, { once: true });
  if (signal?.aborted) release();
  let session: SdkSession | undefined;
  try {
    if (!signal?.aborted) session = await AgentSession.start({ ...options, microphone: false, callbacks: fishCallbacks(callbacks) });
    const room = session?.getRoom();
    if (session && !signal?.aborted) {
      if (!track || !room) throw new Error("Fish Audio session has no microphone to publish");
      // LiveKit enables a raw track when it wraps it for publishing, so the call publishes its own wrapper, muted
      // before publishing when the person has muted, and following their choices until publishing finishes.
      const local = new LocalAudioTrack(track, undefined, true);
      const unwatch = watchMuted?.((isMuted) => void (isMuted ? local.mute() : local.unmute()).catch(() => undefined));
      try {
        if (muted?.()) await local.mute();
        if (!signal?.aborted) await room.localParticipant.publishTrack(local, { source: MICROPHONE_SOURCE });
        while (!signal?.aborted) {
          const requested = Boolean(muted?.());
          await session.setMicMuted(requested);
          if (requested === Boolean(muted?.())) break;
        }
      } finally {
        unwatch?.();
      }
    }
  } catch (error) {
    release();
    await session?.end().catch(() => undefined);
    throw error;
  }
  const live = session;
  return {
    sendUserMessage: (text, sendOptions) => live?.sendUserMessage(text, sendOptions),
    setMicMuted: async (isMuted) => live?.setMicMuted(isMuted),
    end: async () => {
      release();
      await live?.end();
    },
  };
};

type FishRoom = NonNullable<ReturnType<SdkSession["getRoom"]>>;
const MICROPHONE_SOURCE = "microphone" as NonNullable<Parameters<FishRoom["localParticipant"]["publishTrack"]>[1]>["source"];

/** `@fishaudio/agent-client` 1.0.0 rejects the whole session on a callback key that is not one of its events. */
export function fishCallbacks(callbacks: FishSessionOptions["callbacks"]): Partial<AgentSessionCallbacks> {
  return {
    onConnect: callbacks.onConnect,
    onDisconnect: callbacks.onDisconnect,
    onModeChange: callbacks.onModeChange,
    onUserTranscript: callbacks.onUserTranscript,
    onAgentResponseDelta: callbacks.onAgentResponseDelta,
    onError: callbacks.onError,
  };
}

export function isFishMicDenied(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "mic_permission_denied";
}

export interface FishCallHooks {
  request<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T>;
  connected(): void;
  /** What the person is saying, for the caption. */
  heard(text: string): void;
  /** What the agent is saying, for the caption. */
  said(text: string): void;
  /** Live call notice shown while the call is active, or null to clear it. */
  notice?(text: string | null): void;
  /** The provider ended the session. */
  ended(reason: string): void;
  /** On a verbatim call: says the harness's words exactly as written. */
  speak?(text: string): void;
  /** On a verbatim call: the person started or finished saying something. */
  hearing?(on: boolean): void;
  now(): number;
}

type RelayAnswer = { commands: LiveFishRelayCommand[]; closed: boolean };

export class FishCall<S extends RelaySession = LiveFishSessionToken> {
  private readonly transport: { session: S; relayToken: string; verbatim?: true };
  private readonly hooks: FishCallHooks;
  private readonly starter: FishSessionStarter<S>;
  private readonly startedAt: number;
  private session: FishAgentSession | null = null;
  private closed = false;
  private muted = false;
  private readonly muteWatchers = new Set<(muted: boolean) => void>();
  /** The person muted or unmuted before the session joined, so the session gets their latest choice once it does. */
  private mutedBeforeJoin = false;
  private readonly hangUp = new AbortController();
  private outbox: LiveFishRelayEvent[] = [];
  /** How many events the relay has taken; a retried batch carries its first one's number, so none is applied twice. */
  private delivered = 0;
  private flushing: Promise<void> | null = null;
  private readonly segmentStarts = new Map<string, number>();
  private speakingSince: number | null = null;
  private readonly waiting = new Map<string, (content: string | null) => void>();
  private utterances = 0;
  /** Spoken words for the agent held while the person is talking, so it does not answer over them. */
  private held: string[] = [];
  private holdTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(transport: { session: S; relayToken: string; verbatim?: true }, hooks: FishCallHooks, starter: FishSessionStarter<S>) {
    this.transport = transport;
    this.hooks = hooks;
    this.starter = starter;
    this.startedAt = hooks.now();
  }

  /** Joins the session; rejects as the starter does, e.g. with code `mic_permission_denied` or a NotAllowedError. */
  async start(): Promise<void> {
    const session = await this.starter({
      sessionToken: this.transport.session,
      ...(this.transport.verbatim ? { earsOnly: true } : {}),
      clientTools: { [FISH_DELEGATE_TOOL]: (_params, context) => this.delegate(context.callId) },
      clientToolTimeoutMs: CLIENT_TOOL_TIMEOUT_MS,
      signal: this.hangUp.signal,
      muted: () => this.muted,
      watchMuted: (listener) => {
        this.muteWatchers.add(listener);
        return () => this.muteWatchers.delete(listener);
      },
      callbacks: {
        onConnect: () => {
          this.relay({ type: "connected" });
          this.hooks.connected();
        },
        onDisconnect: ({ reason }) => {
          if (this.closed) return;
          this.relay({ type: "ended", reason: /^[a-z_]{0,40}$/.test(reason) ? reason : "" });
          this.hooks.ended(reason);
        },
        onModeChange: (mode) => this.onMode(mode),
        onUserTranscript: (event) => this.onTranscript(event),
        onAgentResponseDelta: (event) => this.hooks.said(event.text),
        onNotice: (text) => this.hooks.notice?.(text),
        onError: (error) => this.relay({ type: "error", code: /^[\w.-]{1,40}$/.test(error.code ?? "") ? error.code! : "error" }),
      },
    });
    if (this.closed) {
      void session.end().catch(() => undefined);
      return;
    }
    this.session = session;
    if (this.mutedBeforeJoin) void session.setMicMuted(this.muted).catch(() => undefined);
    void this.pollLoop();
  }

  /** On a verbatim call, the read-aloud voice started or stopped: the harness keeps what it hears then apart, as on any call. */
  voiceSpeaking(on: boolean): void {
    this.onMode(on ? "speaking" : "listening");
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (!this.session) this.mutedBeforeJoin = true;
    for (const watcher of this.muteWatchers) watcher(muted);
    void this.session?.setMicMuted(muted).catch(() => undefined);
  }

  /** Ends the provider's session and stops relaying. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.hangUp.abort();
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.held = [];
    for (const resolve of this.waiting.values()) resolve(null);
    this.waiting.clear();
    const session = this.session;
    this.session = null;
    void session?.end().catch(() => undefined);
  }

  private now(): number {
    return Math.max(0, this.hooks.now() - this.startedAt);
  }

  private onTranscript(event: { segmentId: string; text: string; final: boolean }): void {
    const verbatim = Boolean(this.transport.verbatim);
    // First, so the read-aloud voice this stops has its turn closed before these words start: they are not its echo.
    if (verbatim && !event.final && event.text.trim()) this.hooks.hearing?.(true);
    if (!this.segmentStarts.has(event.segmentId)) this.segmentStarts.set(event.segmentId, this.now());
    this.hooks.heard(event.text);
    if (!event.final) {
      if (!verbatim && event.text.trim()) this.holdTimer ??= setTimeout(() => this.releaseHeld(), HOLD_WHILE_HEARD_MS);
      return;
    }
    if (!verbatim) this.releaseHeld();
    const startMs = this.segmentStarts.get(event.segmentId)!;
    this.segmentStarts.delete(event.segmentId);
    const text = event.text.trim().slice(0, MAX_TEXT);
    if (text) this.relay({ type: "heard", text, startMs, endMs: Math.max(startMs, this.now()) });
    // Every finished utterance of a verbatim call is a request: nothing waits for the agent to choose to delegate it.
    if (verbatim && text) this.relay({ type: "delegate", id: `utterance-${++this.utterances}`, atMs: this.now() });
    if (verbatim) this.hooks.hearing?.(false);
  }

  private onMode(mode: string): void {
    if (mode === "speaking") {
      this.speakingSince ??= this.now();
      return;
    }
    if (this.speakingSince === null) return;
    this.relay({ type: "spoke", startMs: this.speakingSince, endMs: this.now() });
    this.speakingSince = null;
  }

  /** The harness reads the request from what it heard, never from the agent's arguments. */
  private delegate(callId: string): Promise<unknown> {
    const id = callId.replace(/[^\w.:-]/g, "").slice(0, 120) || `d${this.hooks.now()}`;
    const answer = new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiting.get(id) === done) this.waiting.delete(id);
        resolve(null);
      }, DELEGATE_ANSWER_MS);
      const done = (content: string | null) => {
        clearTimeout(timer);
        resolve(content);
      };
      this.waiting.set(id, done);
    });
    this.relay({ type: "delegate", id, atMs: this.now() });
    return answer.then((content) => content ?? "I am working on it; the result will follow as an update.");
  }

  private relay(event: LiveFishRelayEvent): void {
    if (this.closed) return;
    this.outbox.push(event);
    this.flushing ??= this.flush().finally(() => {
      this.flushing = null;
    });
  }

  private async flush(): Promise<void> {
    await Promise.resolve();
    while (this.outbox.length && !this.closed) {
      const events = this.outbox.slice(0, MAX_EVENTS_PER_POST);
      try {
        const answer = await this.post({ events, from: this.delivered });
        this.delivered += events.length;
        this.outbox.splice(0, events.length);
        this.apply(answer);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }
  }

  private async pollLoop(): Promise<void> {
    let failures = 0;
    while (!this.closed) {
      try {
        const answer = await this.post({ wait: true });
        failures = 0;
        this.apply(answer);
        if (answer.closed) return;
      } catch {
        // Unreachable, the harness can neither answer nor end the call, so it is not left running on Fish.
        if (++failures >= MAX_POLL_FAILURES) {
          this.close();
          this.hooks.ended("relay_unavailable");
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS * failures));
      }
    }
  }

  private post(body: { events?: LiveFishRelayEvent[]; from?: number; wait?: boolean }): Promise<RelayAnswer> {
    return this.hooks.request<RelayAnswer>("/api/live/relay", {
      method: "POST",
      body: JSON.stringify({ sessionId: this.transport.session.session_id, token: this.transport.relayToken, ...body }),
      timeoutMs: 25_000,
    });
  }

  private apply(answer: RelayAnswer): void {
    for (const command of answer.commands ?? []) {
      if (this.closed) return;
      if (command.type === "close") {
        this.close();
        return;
      }
      if (this.transport.verbatim) {
        if (command.kind === "speech") this.hooks.speak?.(command.content);
        continue;
      }
      const waiter = command.delegationId ? this.waiting.get(command.delegationId) : undefined;
      if (waiter) {
        this.waiting.delete(command.delegationId!);
        waiter(command.content);
        continue;
      }
      // A status note is for the agent to know, not to read out.
      if (command.kind === "thinking") this.session?.sendUserMessage(`${FISH_UPDATE_PREFIX} ${command.content}`, { audio: false });
      else if (this.holdTimer) this.held.push(command.content);
      else this.session?.sendUserMessage(`${FISH_UPDATE_PREFIX} ${command.content}`, { audio: true });
    }
  }

  private releaseHeld(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    for (const content of this.held.splice(0)) this.session?.sendUserMessage(`${FISH_UPDATE_PREFIX} ${content}`, { audio: true });
  }
}
