// Audio comes from the harness, which holds the voice keys: the renderer never sees them or calls a voice provider.

import { localSystemVoiceActive, remoteSystemVoice, resolveLocalSystemVoice } from "@/lib/local-voice";
import { recordBlockTiming, recordPrepared, recordSpeakEnter } from "../voice-latency-probe";
import { t, tFromServer } from "@/lib/i18n";
import { serverErrorText } from "@/lib/server-error";
import type { ServerErrorBody } from "../../../shared/server-text";
import { serverFetch } from "../relay-server";
import { captionCues } from "./captions";

export type SpeechStatus = "idle" | "preparing" | "speaking" | "paused";

export interface SpeechSnapshot {
  status: SpeechStatus;
  botId?: string;
  messageId?: string;
  caption?: string;
  error?: string;
}

interface SpeakOptions {
  voiceId?: string;
  botId?: string;
  messageId?: string;
  playbackRate?: number;
  /** Show short caption phrases as the voice advances, keeping the original synthesis blocks. */
  followCaptions?: boolean;
  /** A stream not yet ended has played every block pushed so far. */
  onDrained?: () => void;
  onError?: (error: string) => void;
  /** Something else took the speaker, or it was stopped. */
  onCut?: () => void;
}

/** One spoken reply, fed block by block: blocks come from the committed
 * splitter (`/api/tts/prepare`), the caller decides when each one is closed,
 * and `end` settles after the last queued block has played. */
export interface SpeechStream {
  /** Queue one utterance block; empty blocks are dropped. */
  push(block: string): void;
  /** No further blocks; resolves when everything queued has played. */
  end(): Promise<void>;
  /** Split text through the server's committed splitter; rejects like `speak`. */
  prepare(text: string): Promise<string[]>;
  /** Adopt the completed reply's message id: the snapshot and the probe
   * records carry it from here on. */
  identify(messageId: string | undefined): void;
  /** Tear down this stream's audio, but only while it is still the speaker's
   * current stream: a superseded stream must not silence its successor. */
  cancel(): void;
  /** Surface a fatal error and kill the stream. */
  fail(error: string): void;
}

type TtsErrorBody = Partial<ServerErrorBody>;
type TtsPrepareBody = TtsErrorBody & { ready?: boolean; utterances?: string[] };

const IDLE: SpeechSnapshot = { status: "idle" };
const PREFETCH_WINDOW = 3;

export class Speaker {
  private snapshot: SpeechSnapshot = IDLE;
  private watchers = new Set<(s: SpeechSnapshot) => void>();
  private token = 0;
  private audio: HTMLAudioElement | null = null;
  private startAudio: (() => void) | null = null;
  private playAttempt = 0;
  private objectUrl: string | null = null;
  private settlePlayback: ((finished: boolean) => void) | null = null;
  private request: AbortController | null = null;
  private localUtterance: SpeechSynthesisUtterance | null = null;
  private settleLocalSpeech: ((finished: boolean) => void) | null = null;
  /** Identity is the claim object, not the callback, so an older release cannot clear a newer claim. */
  private externalClaim: { pause: () => void } | null = null;
  private onCut: (() => void) | undefined;

  subscribe(fn: (s: SpeechSnapshot) => void): () => void {
    this.watchers.add(fn);
    fn(this.snapshot);
    return () => this.watchers.delete(fn);
  }

  get state(): SpeechSnapshot {
    return this.snapshot;
  }

  private set(next: SpeechSnapshot) {
    this.snapshot = next;
    for (const watcher of Array.from(this.watchers)) watcher(next);
  }

  private reportError(opts: SpeakOptions, error: string) {
    this.set({ ...IDLE, error });
    opts.onError?.(error);
  }

  private advanceCaption(caption: string) {
    if (this.snapshot.status === "speaking" && caption !== this.snapshot.caption) this.set({ ...this.snapshot, caption });
  }

  isSpeaking(messageId?: string): boolean {
    if (this.snapshot.status === "idle") return false;
    return messageId ? this.snapshot.messageId === messageId : true;
  }

  /** Before the first sound too: what is still being prepared then waits for `resume`. */
  pause() {
    if (this.snapshot.status !== "speaking" && this.snapshot.status !== "preparing") return;
    this.playAttempt++;
    this.audio?.pause();
    if (this.localUtterance) window.speechSynthesis.pause();
    this.set({ ...this.snapshot, status: "paused" });
  }

  resume() {
    if (this.snapshot.status !== "paused") return;
    this.set({ ...this.snapshot, status: this.snapshot.caption === undefined ? "preparing" : "speaking" });
    if (this.localUtterance) window.speechSynthesis.resume();
    else this.startAudio?.();
  }

  stop() {
    this.token += 1;
    const cut = this.onCut;
    this.onCut = undefined;
    const external = this.externalClaim;
    this.externalClaim = null;
    external?.pause();
    this.request?.abort();
    this.request = null;
    const pausedLocal = this.localUtterance && this.snapshot.status === "paused";
    this.settleLocalSpeech?.(false);
    this.settleLocalSpeech = null;
    this.localUtterance = null;
    if (typeof window !== "undefined") window.speechSynthesis?.cancel();
    if (pausedLocal) window.speechSynthesis.resume();
    // Pausing or removing an <audio> source does not reliably fire `ended` or `error`.
    if (this.settlePlayback) this.settlePlayback(false);
    else this.teardownAudio();
    if (this.snapshot.status !== "idle" || this.snapshot.error) this.set(IDLE);
    cut?.();
  }

  claimExternalVoice(pause: () => void): () => void {
    this.stop();
    const claim = { pause };
    this.externalClaim = claim;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.externalClaim === claim) this.externalClaim = null;
    };
  }

  private teardownAudio() {
    this.startAudio = null;
    if (this.audio) {
      this.audio.pause();
      this.audio.src = "";
      this.audio = null;
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  async speak(text: string, opts: SpeakOptions = {}): Promise<void> {
    const stream = this.begin(opts);
    let utterances: string[];
    try {
      utterances = await stream.prepare(text);
    } catch (e) {
      stream.fail(e instanceof Error ? e.message : String(e));
      return;
    }
    for (const utterance of utterances) stream.push(utterance);
    await stream.end();
  }

  begin(opts: SpeakOptions = {}): SpeechStream {
    recordSpeakEnter(opts.messageId);
    this.stop();
    this.onCut = opts.onCut;
    const mine = this.token;
    const controller = new AbortController();
    this.request = controller;
    const live = () => this.token === mine && !controller.signal.aborted;

    this.set({ status: "preparing", botId: opts.botId, messageId: opts.messageId });
    return localSystemVoiceActive()
      ? this.localStream(opts, live, controller)
      : this.networkStream(opts, live, controller);
  }

  /** The completed frame's message id must reach the snapshot and the probe
   * records, which read `opts.messageId` when they fire. */
  private adoptMessageId(opts: SpeakOptions, live: () => boolean, messageId: string | undefined): void {
    opts.messageId = messageId;
    if (live() && this.snapshot.status !== "idle") this.set({ ...this.snapshot, messageId });
  }

  /** The system voice has no splitter round trip: one utterance per block, the
   * whole text for a completed reply, so streaming degrades to speaking at the
   * authoritative frame. */
  private localStream(opts: SpeakOptions, live: () => boolean, controller: AbortController): SpeechStream {
    let chain: Promise<void> = Promise.resolve();
    let closed = false;
    let pushed = false;
    let outstanding = 0;
    return {
      push: (block) => {
        if (closed || !block || !live()) return;
        pushed = true;
        outstanding += 1;
        chain = chain.then(() => (live() ? this.speakWithLocalSystem(block, opts, live) : undefined)).then(() => {
          outstanding -= 1;
          if (!outstanding && !closed && live()) opts.onDrained?.();
        });
      },
      end: async () => {
        closed = true;
        await chain;
        if (!pushed && live()) this.set(IDLE);
        if (this.request === controller) this.request = null;
      },
      prepare: async (text) => [text],
      identify: (messageId) => this.adoptMessageId(opts, live, messageId),
      cancel: () => { if (live()) this.stop(); },
      fail: (error) => {
        closed = true;
        if (live()) {
          controller.abort();
          this.reportError(opts, error);
        }
        if (this.request === controller) this.request = null;
      },
    };
  }

  private networkStream(opts: SpeakOptions, live: () => boolean, controller: AbortController): SpeechStream {
    type Rendered = { blob: Blob; error?: never } | { blob?: never; error: unknown };
    const pending: string[] = [];
    let closed = false;
    let finished = false;
    let running = false;
    let wake: (() => void) | null = null;
    let settleDrained: () => void = () => {};
    const drained = new Promise<void>((resolve) => { settleDrained = resolve; });
    const finish = () => {
      if (finished) return;
      finished = true;
      closed = true;
      wake?.();
      settleDrained();
    };
    const render = (utterance: string, block: number): Promise<Rendered> => {
      recordBlockTiming(opts.messageId, block, "renderStart");
      return this.render(utterance, opts.voiceId, controller.signal).then(
        (blob) => {
          recordBlockTiming(opts.messageId, block, "renderDone");
          return { blob };
        },
        (error: unknown) => ({ error }),
      );
    };
    // Renders not yet played, oldest first; the block playing now still holds its place in the window.
    const queued: Promise<Rendered>[] = [];
    let started = 0;
    const fill = () => {
      while (queued.length < PREFETCH_WINDOW && started < pending.length) {
        queued.push(render(pending[started]!, started));
        started += 1;
      }
    };
    const run = async (): Promise<void> => {
      let at = 0;
      let playedAll = false;
      for (;;) {
        fill();
        const next = queued[0];
        if (!next) {
          if (closed || !live()) {
            playedAll = closed;
            break;
          }
          if (at > 0) opts.onDrained?.();
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const rendered = await next;
        if ("error" in rendered) {
          if (live()) {
            this.reportError(opts, rendered.error instanceof Error ? rendered.error.message : String(rendered.error));
          }
          controller.abort();
          return;
        }
        if (!live()) {
          controller.abort();
          return;
        }
        const status = this.snapshot.status === "paused" ? "paused" : "speaking";
        const text = pending[at]!;
        const cue = opts.followCaptions ? captionCues(text) : undefined;
        this.set({ status, botId: opts.botId, messageId: opts.messageId, caption: cue?.(0) ?? text });
        const played = await this.play(rendered.blob, live, opts.messageId, at, opts.playbackRate ?? 1,
          cue && (fraction => this.advanceCaption(cue(fraction * text.length))));
        if (!played || !live()) {
          if (live()) this.reportError(opts, t("voice.error.clip"));
          controller.abort();
          return;
        }
        queued.shift();
        at += 1;
      }
      if (playedAll && live() && !finished) this.set(IDLE);
      if (this.request === controller) this.request = null;
    };
    const kick = () => {
      if (finished) return;
      wake?.();
      if (running) {
        if (live()) fill();
        return;
      }
      if (!pending.length && !closed) return;
      running = true;
      void run().finally(() => {
        running = false;
        finish();
      });
    };
    return {
      push: (block) => {
        if (finished || !block) return;
        pending.push(block);
        kick();
      },
      end: () => {
        closed = true;
        kick();
        return drained;
      },
      prepare: async (text) => {
        const utterances = await this.prepare(text, opts.voiceId, controller.signal);
        recordPrepared(opts.messageId, utterances.length);
        return utterances;
      },
      identify: (messageId) => this.adoptMessageId(opts, live, messageId),
      cancel: () => { if (live()) this.stop(); },
      fail: (error) => {
        if (finished) return;
        const wasLive = live();
        controller.abort();
        if (wasLive) {
          if (this.settlePlayback) this.settlePlayback(false);
          else this.teardownAudio();
          this.reportError(opts, error);
        }
        if (this.request === controller) this.request = null;
        finish();
      },
    };
  }

  private speakWithLocalSystem(
    text: string,
    opts: SpeakOptions,
    live: () => boolean,
  ): Promise<void> {
    if (!live()) return Promise.resolve();
    const value = text.trim();
    if (!value) {
      this.set(IDLE);
      return Promise.resolve();
    }

    const synth = window.speechSynthesis;
    const utterance = new window.SpeechSynthesisUtterance(value);
    const cue = opts.followCaptions && "onboundary" in utterance ? captionCues(value) : undefined;
    utterance.rate = opts.playbackRate ?? 1;
    const selected = resolveLocalSystemVoice(remoteSystemVoice(opts.botId));
    if (selected) utterance.voice = selected;
    this.localUtterance = utterance;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (finished: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        utterance.onstart = null;
        utterance.onboundary = null;
        utterance.onend = null;
        utterance.onerror = null;
        if (this.localUtterance === utterance) this.localUtterance = null;
        if (this.settleLocalSpeech === finish) this.settleLocalSpeech = null;
        if (live()) {
          if (!finished && error) this.reportError(opts, error);
          else this.set(IDLE);
        }
        resolve();
      };
      this.settleLocalSpeech = finish;
      if (cue) utterance.onboundary = event => {
        if (live() && !settled) this.advanceCaption(cue(event.charIndex));
      };
      utterance.onstart = () => {
        if (live()) {
          this.set({
            status: "speaking",
            botId: opts.botId,
            messageId: opts.messageId,
            caption: cue?.(0) ?? value,
          });
        }
      };
      utterance.onend = () => finish(true);
      utterance.onerror = (event) => {
        const interrupted = event.error === "canceled" || event.error === "interrupted";
        finish(false, interrupted ? undefined : t("voice.error.macPlay"));
      };
      try {
        synth.speak(utterance);
      } catch {
        finish(false, t("voice.error.macStart"));
      }
    });
  }

  /** Splits text into utterance blocks as a stream's `prepare` does, without taking the speaker. */
  prepareText(text: string, opts: { voiceId?: string; signal?: AbortSignal } = {}): Promise<string[]> {
    return localSystemVoiceActive() ? Promise.resolve([text]) : this.prepare(text, opts.voiceId, opts.signal ?? new AbortController().signal);
  }

  private async prepare(text: string, voiceId: string | undefined, signal: AbortSignal): Promise<string[]> {
    const res = await serverFetch("/api/tts/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, voiceId }),
      signal,
    });
    const body: TtsPrepareBody = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(serverErrorText(body, body.error ?? t("voice.error.service", { status: res.status })));
    if (!body.ready) {
      throw new Error(t("voice.error.notReady"));
    }
    return body.utterances ?? [];
  }

  private async render(text: string, voiceId: string | undefined, signal: AbortSignal): Promise<Blob> {
    const res = await serverFetch("/api/tts/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, voiceId }),
      signal,
    });
    if (!res.ok) {
      const body: TtsErrorBody = await res.json().catch(() => ({}));
      // OpenAI readout names its refusal with a voice.openai.error.* key; any other key that isn't a serverError.* is not ours to show.
      const voiceKey = body.errorKey?.startsWith("voice.openai.error.") ? body.errorKey : undefined;
      throw new Error(serverErrorText(body, tFromServer(voiceKey, body.error) ?? t("voice.error.service", { status: res.status })));
    }
    return res.blob();
  }

  private play(blob: Blob, live: () => boolean, probeMessageId?: string, probeBlock?: number, playbackRate = 1, progress?: (fraction: number) => void): Promise<boolean> {
    return new Promise((resolve) => {
      if (!live()) return resolve(false);
      this.teardownAudio();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.playbackRate = playbackRate;
      audio.preservesPitch = true;
      this.audio = audio;
      this.objectUrl = url;
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        audio.onended = null;
        audio.onerror = null;
        audio.ontimeupdate = null;
        if (probeMessageId !== undefined && probeBlock !== undefined) {
          recordBlockTiming(probeMessageId, probeBlock, "audioEnd");
        }
        if (this.settlePlayback === done) this.settlePlayback = null;
        if (this.audio === audio) this.teardownAudio();
        resolve(ok);
      };
      this.settlePlayback = done;
      if (progress) audio.ontimeupdate = () => {
        if (settled || !live() || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
        progress(audio.currentTime / audio.duration);
      };
      audio.onended = () => done(true);
      audio.onerror = () => done(false);
      let started = false;
      this.startAudio = () => {
        const attempt = ++this.playAttempt;
        void audio.play().then(
          () => {
            if (settled || started || attempt !== this.playAttempt) return;
            started = true;
            if (probeMessageId !== undefined && probeBlock !== undefined) {
              recordBlockTiming(probeMessageId, probeBlock, "audioStart");
            }
          },
          () => {
            // Pausing while play() is pending rejects that attempt, even if Resume has already started another.
            if (attempt === this.playAttempt) done(false);
          },
        );
      };
      if (this.snapshot.status !== "paused") this.startAudio();
    });
  }
}

export const speaker = new Speaker();
