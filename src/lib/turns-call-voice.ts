// The voice of a Take turns call: a reply is read while it is written, and tool lines and the call's own questions wait
// their turn behind it, so nothing it says cuts off anything else it says.
import type { SpeechStream } from "@/lib/tts";
import type { LiveReplyItem } from "@/state/live-reply";
import { stripLeakedSystemHarnessMessages } from "../../shared/system-message-guard";
import { closableLength, settledBlocks, settledStreamText, speakableStreamText } from "./streamed-speech-text";

export interface TurnsVoiceSink {
  begin(opts: TurnsVoiceOptions & { onDrained?: () => void; onError?: (error: string) => void; onCut?: () => void }): SpeechStream;
  prepareText(text: string, opts: { voiceId?: string; signal?: AbortSignal }): Promise<string[]>;
}

export interface TurnsVoiceOptions {
  botId: string;
  voiceId?: string;
  playbackRate?: number;
  /** Speak only each turn's final answer, once the turn has ended. */
  finalOnly?: boolean;
  busy?: boolean;
}

/** `reply`: a message of the bot. `line`: what a tool is doing. `prompt`: the call's own words, such as an approval. */
type Kind = "reply" | "line" | "prompt";

interface Part {
  kind: Kind;
  /** The message a reply is saved as: its item id, or its own id when it never streamed. */
  key?: string;
  turnId?: string;
  text: string;
  askedLength: number;
  final: boolean;
  /** `saved`: its message is on its way. `lost`: its stream broke off, and its message may still come. */
  stream: "open" | "saved" | "lost";
  split: boolean;
  splitting: boolean;
  closedBlocks: string[];
  waiting: string[];
  failure: string | null;
  /** `false`: held until its turn ends and it is known to be the final answer. */
  ready: boolean;
  order: number;
  waitingForRow?: ReturnType<typeof setTimeout>;
  controller: AbortController;
}

/** How many of its blocks the voice was given. */
const said = (part: Part) => part.closedBlocks.length - part.waiting.length;

export type TurnsPhase = "listening" | "sending" | "working" | "speaking";

/** How long after the turn a call still waits for a saved reply the page has not drawn. */
export const SAVED_REPLY_WAIT_MS = 5_000;

/** What a call does once it has nothing else to do. The microphone opens only here: never over the voice, nor while the
 * bot may say more, and always once neither holds. */
export function turnsPhase(phase: TurnsPhase, now: { speaking: boolean; writing: boolean; busy: boolean; toAsk: boolean; asked: boolean }): TurnsPhase {
  if (now.speaking) return "speaking";
  if (now.toAsk) return "working";
  if (now.asked) return "listening";
  if (now.busy || now.writing) return "working";
  return phase === "sending" ? "sending" : "listening";
}

/** Replies a call on this page began and is done with: read, stopped or replaced. Nothing says them again, so read-aloud
 * does not start over when the person hangs up in the middle of one. */
const heard = new Set<string>();
const MAX_HEARD = 500;
const over = (key: string) => {
  heard.add(key);
  if (heard.size > MAX_HEARD) heard.delete(heard.values().next().value!);
};
export function heardOnCall(reply: { id?: string; itemId?: string } | undefined): boolean {
  const key = reply?.itemId ?? reply?.id;
  return key !== undefined && heard.has(key);
}

export class TurnsCallVoice {
  private parts: Part[] = [];
  private playing: { part: Part; stream: SpeechStream; closing: boolean } | null = null;
  private told = "";
  private gathering = false;
  /** Lost replies that ended early: the blocks said so far, to go on from when the message comes. */
  private readonly unfinished = new Map<string, { turnId?: string; blocks: readonly string[] }>();
  private sequence = 0;
  private turnEnded = false;
  private finalGiven = false;
  private releaseQueued = false;
  private seenTurnId: string | undefined;
  private readonly stoppedTurns = new Set<string>();
  private readonly retiredTurns = new Set<string>();
  private modeWasFinalOnly: boolean | undefined;

  constructor(
    private readonly sink: TurnsVoiceSink,
    private readonly options: () => TurnsVoiceOptions,
    private readonly onCall: () => boolean,
    private readonly changed: () => void,
  ) {}

  get speaking(): boolean {
    return this.playing !== null || this.parts.some((part) => part.ready && (part.final || part.waiting.length > 0));
  }

  get writing(): boolean {
    return this.parts.some((part) => !part.ready || !part.final);
  }

  private get finalOnly(): boolean {
    return this.options().finalOnly === true;
  }

  /** Releases replies held by final-only mode if the person switches it off during a call. */
  syncFinalOnly(): void {
    const now = this.finalOnly;
    const before = this.modeWasFinalOnly;
    this.modeWasFinalOnly = now;
    if (now || before !== true) return;
    for (const part of this.parts) {
      if (part.kind !== "reply" || part.ready) continue;
      part.ready = true;
      this.split(part);
    }
    this.next();
  }

  private remember(set: Set<string>, key: string | undefined): void {
    if (key === undefined) return;
    set.add(key);
    if (set.size > 200) set.delete(set.values().next().value!);
  }

  private isRetired(turnId: string | undefined): boolean {
    return turnId !== undefined && this.retiredTurns.has(turnId);
  }

  private isStopped(turnId: string | undefined): boolean {
    return turnId !== undefined && this.stoppedTurns.has(turnId);
  }

  private retireTurn(turnId: string): void {
    this.remember(this.retiredTurns, turnId);
    for (const part of this.parts.filter((one) => one.kind === "reply" && one.turnId === turnId)) this.retire(part);
  }

  private newFinalTurn(turnId: string | undefined, fromMessage = false): void {
    const busy = this.options().busy === true;
    if (turnId !== undefined) {
      if (this.seenTurnId === turnId) return;
      const endedWhileIdle = fromMessage && this.turnEnded && !busy;
      if (this.seenTurnId !== undefined) this.retireTurn(this.seenTurnId);
      this.seenTurnId = turnId;
      this.finalGiven = false;
      if (!endedWhileIdle) this.turnEnded = false;
      return;
    }
    if (!fromMessage) {
      this.turnEnded = false;
      this.finalGiven = false;
      return;
    }
    if (this.turnEnded && !busy) {
      this.finalGiven = false;
      return;
    }
    if (this.turnEnded) {
      this.turnEnded = false;
      this.finalGiven = false;
    }
  }

  private retire(part: Part): void {
    this.drop(part, true);
  }

  /** Several rows the page drew at once: the call hears of them when all are in their places. */
  together(rows: () => void): void {
    this.syncFinalOnly();
    this.gathering = true;
    try { rows(); } finally { this.gathering = false; }
    this.tell();
  }

  /** The replies as they stream; `lost` when words of the stream were missed. One saved as a message is left to `message`. */
  streamed(items: readonly LiveReplyItem[], lost = false): void {
    if (!this.onCall()) return;
    this.syncFinalOnly();
    const finalOnly = this.finalOnly;
    for (const part of this.parts) {
      if (part.final || part.stream !== "open") continue;
      const item = items.find((one) => one.itemId === part.key);
      if (item) part.stream = item.savedAs === undefined ? "open" : "saved";
      else if (lost) part.stream = "lost";
      // The bot left this message unfinished, so it is never saved.
      else this.drop(part);
    }
    for (const item of items) {
      if (item.itemId === undefined || item.savedAs !== undefined || heard.has(item.itemId)) continue;
      if (finalOnly && (this.isRetired(item.turnId) || this.isStopped(item.turnId))) continue;
      let part = this.parts.find((one) => one.key === item.itemId);
      if (!part) {
        if (finalOnly) this.newFinalTurn(item.turnId);
        part = this.add("reply", { key: item.itemId, turnId: item.turnId });
        if (finalOnly) this.replaceOlderTurns(part);
      }
      if (finalOnly) {
        const text = stripLeakedSystemHarnessMessages(speakableStreamText(item.text));
        if (part.final || text === part.text) continue;
        part.text = text;
        if (part.ready) this.split(part);
        continue;
      }
      const text = settledStreamText(item.text), closable = closableLength(text, part.askedLength);
      if (part.final || closable === part.askedLength) continue;
      part.askedLength = closable;
      part.text = text;
      this.split(part);
    }
    this.next();
  }

  /** A saved reply: whatever was not said while it was written follows. Telling it twice says it once. */
  message(message: { id: string; itemId?: string; turnId?: string; text: string }): void {
    const key = message.itemId ?? message.id;
    const begun = this.unfinished.get(key);
    if (!this.onCall() || (heard.has(key) && !begun)) return;
    this.syncFinalOnly();
    if (this.finalOnly) {
      if (this.isRetired(message.turnId) || this.isStopped(message.turnId)) {
        over(key);
        return;
      }
      const text = stripLeakedSystemHarnessMessages(message.text);
      if (!text.trim()) {
        const old = this.parts.find((one) => one.key === key);
        if (old) this.retire(old);
        else over(key);
        return;
      }
      if (this.turnEnded && this.finalGiven && message.turnId !== undefined && message.turnId === this.seenTurnId) {
        over(key);
        return;
      }
      this.newFinalTurn(message.turnId, true);
      let part = this.parts.find((one) => one.key === key);
      if (!part) {
        part = this.add("reply", { key, turnId: message.turnId }, this.firstWriting());
        this.replaceOlderTurns(part);
      }
      if (part.final && !begun) return;
      this.unfinished.delete(key);
      if (begun) part.closedBlocks = [...begun.blocks];
      part.final = true;
      part.split = false;
      part.text = text;
      part.controller.abort();
      part.controller = new AbortController();
      if (this.turnEnded) this.scheduleFinal();
      else if (part.ready) this.split(part);
      this.tell();
      return;
    }
    const part = this.parts.find((one) => one.key === key) ?? this.add("reply", { key, turnId: message.turnId }, this.firstWriting());
    if (part.final && !begun) return;
    this.unfinished.delete(key);
    if (begun) part.closedBlocks = [...begun.blocks];
    part.final = true;
    part.split = false;
    part.text = stripLeakedSystemHarnessMessages(message.text);
    part.controller.abort();
    part.controller = new AbortController();
    this.split(part);
    this.tell();
  }

  /** What a tool is doing, after what was said before it. Right behind another such line it is left out, so a run of
   * tools never holds up the answer, and so is one that comes when what follows it is already being said. */
  line(text: string, turnId?: string): void {
    this.syncFinalOnly();
    if (this.finalOnly) return;
    const at = this.firstWriting(), after = this.parts[at];
    if (this.parts[at - 1]?.kind === "line" || (after && said(after) > 0)) return;
    this.say(text, "line", turnId);
  }

  prompt(text: string): void {
    this.say(text, "prompt");
  }

  /** Silence now: what was being said or waiting is dropped, and the rest of a reply already begun is not said. After the
   * turn nothing is waited for either. */
  silence(turnIsOver = false): void {
    this.syncFinalOnly();
    const replies = this.finalOnly ? this.parts.filter((part) => part.kind === "reply") : [];
    this.interrupt((part) => turnIsOver || part.final || part.closedBlocks.length > 0 || (this.finalOnly && part.kind === "reply" && !part.ready));
    for (const part of replies) if (!this.parts.includes(part) && part.key !== undefined) over(part.key);
    this.next();
  }

  /** The bot's turn is over: a reply whose stream was lost ends with what was closed, unless its message still comes. So
   * does a saved one the page does not draw in time. */
  turnOver(): void {
    this.syncFinalOnly();
    if (this.finalOnly) {
      this.endFinalTurn();
      return;
    }
    for (const part of this.parts) {
      if (part.final) continue;
      if (part.stream === "lost") this.endEarly(part);
      else if (part.stream === "saved") part.waitingForRow ??= setTimeout(() => { this.endEarly(part); this.next(); }, SAVED_REPLY_WAIT_MS);
    }
    this.next();
  }

  private endFinalTurn(): void {
    if (!this.onCall() || this.turnEnded) {
      this.next();
      return;
    }
    this.turnEnded = true;
    const replies = this.parts.filter((part) => part.kind === "reply");
    const final = replies.reduce<Part | undefined>((latest, part) => !latest || part.order > latest.order ? part : latest, undefined);
    for (const part of replies) if (part !== final) this.retire(part);
    if (!final) {
      this.next();
      return;
    }
    if (this.isRetired(final.turnId) || this.isStopped(final.turnId)) {
      this.retire(final);
      this.finalGiven = true;
      this.next();
      return;
    }
    if (final.final) {
      this.scheduleFinal();
    } else if (final.stream === "saved") {
      final.ready = true;
      final.waitingForRow ??= setTimeout(() => {
        if (!this.parts.includes(final)) return;
        this.drop(final);
        this.next();
      }, SAVED_REPLY_WAIT_MS);
    } else if (final.stream === "lost") {
      this.drop(final);
    } else {
      this.scheduleFinal();
    }
    this.next();
  }

  private scheduleFinal(): void {
    if (this.releaseQueued) return;
    this.releaseQueued = true;
    queueMicrotask(() => {
      this.releaseQueued = false;
      if (!this.onCall() || !this.turnEnded || this.finalGiven) return;
      const replies = this.parts.filter((part) => part.kind === "reply");
      const final = replies.reduce<Part | undefined>((latest, part) => !latest || part.order > latest.order ? part : latest, undefined);
      if (!final) return;
      for (const part of replies) if (part !== final) this.retire(part);
      if (this.isRetired(final.turnId) || this.isStopped(final.turnId)) {
        this.retire(final);
        this.finalGiven = true;
        this.next();
        return;
      }
      if (final.final) {
        final.ready = true;
        clearTimeout(final.waitingForRow);
        this.finalGiven = true;
        this.split(final);
        this.next();
      } else if (final.stream === "open" && final.text.trim()) {
        final.ready = true;
        final.final = true;
        final.split = false;
        if (final.key !== undefined) over(final.key);
        this.finalGiven = true;
        this.split(final);
        this.next();
      } else if (!final.final && final.stream !== "saved") {
        this.drop(final);
        this.next();
      }
    });
  }

  private endEarly(part: Part): void {
    if (part.final || !this.parts.includes(part)) return;
    if (!part.closedBlocks.length) return this.drop(part);
    part.final = part.split = true;
    this.unfinished.set(part.key!, { turnId: part.turnId, blocks: part.closedBlocks });
    if (this.playing?.part === part) this.finish();
  }

  /** The person stopped the turn (every turn, without an id): nothing it wrote is said any more. A question being asked
   * is asked to its end: the server may refuse the Stop, and then the next yes answers that question. */
  stopTurn(items: readonly LiveReplyItem[], turnId?: string): void {
    this.syncFinalOnly();
    const stopped = (one: { turnId?: string }) => turnId === undefined || one.turnId === turnId;
    const dropping = this.finalOnly ? this.parts.filter((part) => part.kind === "reply" && stopped(part)) : [];
    for (const item of items) if (item.itemId !== undefined && stopped(item)) {
      over(item.itemId);
      if (this.finalOnly) this.remember(this.stoppedTurns, item.turnId);
    }
    if (this.finalOnly) {
      if (turnId !== undefined) this.remember(this.stoppedTurns, turnId);
      else for (const part of this.parts) if (part.kind === "reply" && part.turnId !== undefined) this.remember(this.stoppedTurns, part.turnId);
    }
    this.interrupt((part) => part.kind !== "prompt" && stopped(part));
    if (this.finalOnly) {
      for (const part of dropping) {
        if (!this.parts.includes(part) && part.key !== undefined) over(part.key);
        if (part.turnId !== undefined) this.remember(this.stoppedTurns, part.turnId);
      }
    }
    this.next();
  }

  /** The person hung up. A reply not begun yet is left to read-aloud. */
  end(): void {
    this.syncFinalOnly();
    this.unfinished.clear();
    for (const part of this.parts) this.drop(part, said(part) > 0);
  }

  private say(text: string, kind: Kind, turnId?: string): void {
    if (!this.onCall() || !text.trim()) return;
    const part = this.add(kind, { turnId }, kind === "line" ? this.firstWriting() : undefined);
    part.final = true;
    part.text = text;
    this.split(part);
    this.tell();
  }

  /** Where a saved row goes: the page draws rows later than words stream in, and a reply still being written comes after
   * every row there is. */
  private firstWriting(): number {
    const at = this.parts.findIndex((part) => !part.final);
    return at < 0 ? this.parts.length : at;
  }

  private add(kind: Kind, more: { key?: string; turnId?: string }, at = this.parts.length): Part {
    const part: Part = { kind, ...more, text: "", askedLength: 0, final: false, stream: "open", split: false, splitting: false, closedBlocks: [], waiting: [], failure: null, ready: kind !== "reply" || !this.finalOnly, order: ++this.sequence, controller: new AbortController() };
    this.parts = this.parts.toSpliced(at, 0, part);
    return part;
  }

  private split(part: Part): void {
    if (part.splitting || !part.ready) return;
    part.splitting = true;
    void (async () => {
      for (let asked: string | null = null; this.parts.includes(part) && !part.split && (asked !== part.text || part.final);) {
        const { text, final } = part;
        asked = text;
        let blocks: string[];
        try {
          blocks = text.trim() ? await this.sink.prepareText(text, { voiceId: this.options().voiceId, signal: part.controller.signal }) : [];
        } catch (error) {
          if (!final) continue;
          part.failure = error instanceof Error ? error.message : String(error);
          blocks = part.closedBlocks;
        }
        if (!final && part.final) continue;
        this.close(part, final ? blocks : settledBlocks(blocks), final);
      }
      part.splitting = false;
    })();
  }

  private close(part: Part, closed: string[], final: boolean): void {
    if (!this.parts.includes(part) || (part.split && !final)) return;
    let same = 0;
    while (same < closed.length && closed[same] === part.closedBlocks[same]) same += 1;
    if (!final && same < part.closedBlocks.length) return;
    const fresh = closed.slice(same);
    part.waiting = part.waiting.slice(0, Math.max(0, same - said(part)));
    if (fresh.length && !part.closedBlocks.length && part.kind === "reply") this.replaceOlderTurns(part);
    part.closedBlocks = closed;
    if (final) part.split = true;
    for (const block of fresh) this.push(part, block);
    if (this.playing?.part === part && final) this.finish();
    this.next();
  }

  /** The answer to something newer takes over from what stands before it, as the person has moved on. */
  private replaceOlderTurns(reply: Part): void {
    if (reply.turnId === undefined) return;
    const older = (one: { turnId?: string }) => one.turnId !== undefined && one.turnId !== reply.turnId;
    const before = this.parts.slice(0, this.parts.indexOf(reply));
    this.remove((part) => before.includes(part) && older(part));
    for (const [key, one] of this.unfinished) if (older(one)) this.unfinished.delete(key);
  }

  private push(part: Part, block: string): void {
    const playing = this.playing;
    if (playing?.part === part && !playing.closing) playing.stream.push(block);
    else part.waiting.push(block);
  }

  private next(): void {
    if (!this.playing && this.onCall()) {
      let waiting = false;
      for (const part of this.parts) {
        if (!part.ready) { waiting = true; continue; }
        if (part.waiting.length || part.failure !== null) {
          if (waiting && part.kind !== "prompt") break;
          this.play(part);
          break;
        }
        if (part.split) this.drop(part);
        else if (part.final) break;
        // A reply in the middle of a sentence keeps its place, but a question the bot waits on is asked meanwhile.
        else waiting = true;
      }
    }
    this.tell();
  }

  private play(part: Part): void {
    const own = (stop: () => void) => () => { if (this.playing?.stream === stream) stop(); };
    const stream: SpeechStream = this.sink.begin({
      ...this.options(),
      // The speaker goes on to wait for the next block only after this returns.
      onDrained: () => queueMicrotask(own(() => this.finish())),
      onError: () => own(() => this.giveUp(part))(),
      onCut: () => own(() => this.standBack())(),
    });
    this.playing = { part, stream, closing: false };
    const blocks = part.waiting.splice(0);
    for (const block of blocks) stream.push(block);
    if (part.failure !== null && !blocks.length) stream.fail(part.failure);
    else if (part.split) this.finish();
  }

  private finish(): void {
    const playing = this.playing;
    if (!playing || playing.closing) return;
    playing.closing = true;
    void playing.stream.end().then(() => {
      if (this.playing !== playing) return;
      this.playing = null;
      this.next();
    });
  }

  private giveUp(part: Part): void {
    this.playing = null;
    this.drop(part);
    this.next();
  }

  /** The person hung up, or something else took the speaker, such as a voice note. It is still taking it now, so nothing may start yet. */
  private standBack(): void {
    if (!this.onCall()) return this.end();
    this.interrupt((part) => part.final || part.closedBlocks.length > 0);
    queueMicrotask(() => this.next());
  }

  private interrupt(which: (part: Part) => boolean): void {
    this.unfinished.clear();
    this.remove(which);
  }

  private remove(which: (part: Part) => boolean): void {
    for (const part of this.parts.filter(which)) this.drop(part);
  }

  private drop(part: Part, isOver = part.final || part.closedBlocks.length > 0): void {
    this.parts = this.parts.filter((other) => other !== part);
    if (part.key !== undefined && isOver) over(part.key);
    part.controller.abort();
    clearTimeout(part.waitingForRow);
    if (this.playing?.part !== part) return;
    const { stream } = this.playing;
    this.playing = null;
    stream.cancel();
  }

  private tell(): void {
    if (this.gathering) return;
    const now = `${this.speaking} ${this.writing}`;
    if (now === this.told) return;
    this.told = now;
    this.changed();
  }
}
