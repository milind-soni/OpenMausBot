// The voice of a verbatim Live call: the bot's read-aloud voice says its replies and the harness's lines one after
// another, never while the person is talking, and stops when they talk over it.
import { speaker, type SpeechStream } from "@/lib/tts";

export interface CallVoiceTarget {
  botId: string;
  threadId: string;
  voiceId?: string;
  playbackRate?: number;
}

/** The Speaker surface the call's voice drives. */
export interface CallVoiceSink {
  begin(opts: { botId?: string; voiceId?: string; messageId?: string; playbackRate?: number; onDrained?: () => void }): SpeechStream;
  prepareText(text: string, opts: { voiceId?: string; signal?: AbortSignal }): Promise<string[]>;
}

export interface CallVoiceHooks {
  /** The voice started or stopped speaking. */
  speaking?(on: boolean): void;
  /** The person talked over the voice, which stopped. */
  interrupted?(): void;
}

type SpeechOptions = { botId?: string; voiceId?: string; messageId?: string; playbackRate?: number };

/** One reply or line: blocks wait here until it is this one's turn, then go to a stream of the speaker. */
interface Part {
  opts: SpeechOptions;
  blocks: string[];
  ended: boolean;
  gone: boolean;
  stream: SpeechStream | null;
  messageId?: string;
  controller: AbortController;
  settle: () => void;
  done: Promise<void>;
}

export class CallVoice {
  private target: CallVoiceTarget | null = null;
  private hooks: CallVoiceHooks = {};
  private waiting: Part[] = [];
  private playing: Part | null = null;
  /** A reply that has said everything it has so far, its stream kept open for what it writes next, until another part speaks. */
  private idle: Part | null = null;
  private hearing = false;
  private speakingNow = false;

  constructor(private readonly sink: CallVoiceSink) {}

  start(target: CallVoiceTarget, hooks: CallVoiceHooks = {}): void {
    this.stop();
    this.target = target;
    this.hooks = hooks;
  }

  stop(): void {
    for (const part of [...this.waiting, ...(this.playing ? [this.playing] : [])]) this.drop(part);
    this.waiting = [];
    if (this.playing?.stream) this.playing.stream.cancel();
    this.playing = null;
    this.closeIdle();
    this.setSpeaking(false);
    this.target = null;
    this.hooks = {};
    this.hearing = false;
  }

  /** The call this page speaks for in `threadId`, if any. */
  speaksFor(threadId: string): CallVoiceTarget | null {
    return this.target?.threadId === threadId ? this.target : null;
  }

  isSpeaking(): boolean {
    return this.speakingNow;
  }

  /** A reply's speech, queued behind whatever is said or waiting now. */
  begin(opts: SpeechOptions): SpeechStream {
    let settle!: () => void;
    const part: Part = {
      opts: { ...opts }, blocks: [], ended: false, gone: false, stream: null, messageId: opts.messageId,
      controller: new AbortController(), settle: () => settle(), done: new Promise<void>((resolve) => { settle = resolve; }),
    };
    if (!this.target) this.drop(part);
    else this.waiting.push(part);
    return {
      push: (block) => {
        if (part.gone || !block) return;
        if (this.playing === part) {
          part.stream!.push(block);
          return;
        }
        part.blocks.push(block);
        // A reply cut off by the person, or one that said all it had, picks up again with what it says next.
        if (!this.waiting.includes(part)) this.waiting.unshift(part);
        this.next();
      },
      end: () => {
        part.ended = true;
        if (this.playing === part) this.finish(part);
        else if (!part.blocks.length) this.forget(part);
        else this.next();
        return part.done;
      },
      prepare: (text) => this.sink.prepareText(text, { voiceId: part.opts.voiceId, signal: part.controller.signal }),
      identify: (messageId) => {
        part.messageId = messageId;
        part.stream?.identify(messageId);
      },
      cancel: () => this.forget(part, true),
      fail: (error) => {
        if (part.stream) part.stream.fail(error);
        this.forget(part);
      },
    };
  }

  /** Says a line exactly as written, after what is queued. */
  say(text: string): void {
    const target = this.target;
    if (!target || !text.trim()) return;
    const stream = this.begin({ botId: target.botId, voiceId: target.voiceId, playbackRate: target.playbackRate });
    void stream.prepare(text).then((blocks) => {
      for (const block of blocks) stream.push(block);
      void stream.end();
    }, () => stream.cancel());
  }

  /** The person is (or stopped) talking: nothing new starts over them, and what is speaking stops. */
  hearingChanged(on: boolean): void {
    this.hearing = on;
    if (on) this.interrupt();
    else this.next();
  }

  private interrupt(): void {
    const part = this.playing;
    if (!part) return;
    this.playing = null;
    const stream = part.stream;
    part.stream = null;
    part.blocks = [];
    stream?.cancel();
    if (part.ended) this.drop(part);
    this.setSpeaking(false);
    this.hooks.interrupted?.();
  }

  private next(): void {
    if (this.playing || this.hearing || !this.target) return;
    const index = this.waiting.findIndex((part) => part.blocks.length > 0);
    if (index < 0) {
      this.setSpeaking(false);
      return;
    }
    const part = this.waiting.splice(index, 1)[0]!;
    if (this.idle === part) this.idle = null;
    else {
      this.closeIdle();
      const stream: SpeechStream = this.sink.begin({ ...part.opts, ...(part.messageId ? { messageId: part.messageId } : {}), onDrained: () => this.drained(part, stream) });
      part.stream = stream;
    }
    this.playing = part;
    this.setSpeaking(true);
    for (const block of part.blocks.splice(0)) part.stream!.push(block);
    if (part.ended) this.finish(part);
  }

  /** The playing reply said all it has so far: the voice is quiet, and other lines may speak, until it writes more. */
  private drained(part: Part, stream: SpeechStream): void {
    if (this.playing !== part || part.stream !== stream || part.ended) return;
    this.playing = null;
    this.idle = part;
    this.next();
  }

  private closeIdle(): void {
    const part = this.idle;
    this.idle = null;
    const stream = part?.stream;
    if (part) part.stream = null;
    stream?.cancel();
  }

  private finish(part: Part): void {
    const stream = part.stream!;
    void stream.end().then(() => {
      if (this.playing !== part || part.stream !== stream) return;
      this.playing = null;
      this.drop(part);
      this.next();
    });
  }

  private forget(part: Part, stop = false): void {
    this.waiting = this.waiting.filter((waiting) => waiting !== part);
    if (this.idle === part) this.closeIdle();
    if (this.playing === part) {
      if (stop) part.stream?.cancel();
      this.playing = null;
      this.drop(part);
      this.next();
      return;
    }
    this.drop(part);
  }

  private drop(part: Part): void {
    if (part.gone) return;
    part.gone = true;
    part.controller.abort();
    part.settle();
  }

  private setSpeaking(on: boolean): void {
    if (this.speakingNow === on) return;
    this.speakingNow = on;
    this.hooks.speaking?.(on);
  }
}

export const callVoice = new CallVoice(speaker);
