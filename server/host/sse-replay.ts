import type { RuntimeEvent } from "../contracts.ts";
import type { StreamCursor } from "./event-stream-cursor.ts";

/** What a frame says, and how it is written for an admin's stream and for any other. */
export interface FrameBody {
  json: string | null;
  clientJson: string | null;
  payload: Record<string, unknown> | null;
}

export interface ReplayFrame extends FrameBody {
  seq: number;
  kind: string;
  /** Only this person's streams get it (a Team Cloud's room as they read it). */
  person?: string;
  /** The same change for streams that get the whole bot for it, which are not sent the body above; null when it was not
   * built. `oneThread`: which streams those are (BotFrameForm). */
  whole?: FrameBody | null;
  oneThread?: boolean;
}

/** A replayed frame, and where the stream is once it has it. */
export interface ReplaySend {
  kind: string;
  json: string;
  at: StreamCursor;
}

export const REPLAY_MAX_FRAMES = 10_000;
/** A bot frame carries every task the bot has, so a few hundred of them can hold hundreds of megabytes. */
export const REPLAY_MAX_CHARS = 8_000_000;
/** A gap this short is replayed to any stream, whatever its size. */
export const REPLAY_SHORT_GAP = 500;
/** A longer gap is replayed only up to this size: past it, a new snapshot is the smaller download for most accounts. */
export const REPLAY_LONG_GAP_MAX_BYTES = 512 * 1024;
/** Nor is a longer gap replayed when it began before this: a client shows and speaks what it is sent, however old. */
export const REPLAY_LONG_GAP_MAX_MS = 5 * 60_000;

export const numberedJson = (payload: Record<string, unknown>, seq: number) => JSON.stringify({ ...payload, seq });

/** A frame's payload is kept beside its serialization and costs about as much again. */
function retainedChars(entry: FrameBody & Pick<ReplayFrame, "whole">): number {
  const chars = entry.json?.length ?? 0;
  const clientChars = entry.clientJson !== entry.json ? entry.clientJson?.length ?? 0 : 0;
  return chars + clientChars + (entry.payload ? chars : 0) + (entry.whole ? retainedChars(entry.whole) : 0);
}

/** Kinds that mean something only live: the buffer keeps their sequence slot, so resume-gap detection still works, and
 * never the frame. A screen is a large picture, stale at once; a Cloud home's `power` frame ("going to sleep"), replayed
 * to a page that reconnects after waking the home, would send that page straight back to sleep. */
const LIVE_ONLY = new Set(["screen", "power"]);
const isEmptySlot = (frame: ReplayFrame) => frame.json === null && frame.clientJson === null;

type TextDelta = Extract<RuntimeEvent, { type: "content.delta" }>;

/** The frame's words, when every stream that may read their conversation gets the same frame. */
function textDelta(frame: ReplayFrame): TextDelta | null {
  if (frame.kind !== "runtime" || frame.json === null || frame.clientJson !== frame.json || frame.person || frame.whole !== undefined) return null;
  const event = frame.payload?.event as RuntimeEvent | undefined;
  return event?.type === "content.delta" ? event : null;
}

const isDeltasOwn = (field: string) => field === "eventId" || field === "createdAt" || field === "delta";
function continues(before: TextDelta, next: TextDelta): boolean {
  const a = before as unknown as Record<string, unknown>, b = next as unknown as Record<string, unknown>;
  for (const field in a) if (!isDeltasOwn(field) && a[field] !== b[field]) return false;
  for (const field in b) if (!(field in a)) return false;
  return true;
}

interface MergedText {
  firstSeq: number;
  last: ReplayFrame;
  event: TextDelta;
  delta: string;
}

function mergedFrame({ last, event, delta }: MergedText): ReplayFrame {
  if (event.delta === delta) return last;
  const payload = { ...last.payload, event: { ...event, delta } };
  const json = numberedJson(payload, last.seq);
  return { ...last, payload, json, clientJson: json };
}

function* eachAfter(frames: Iterable<ReplayFrame>, from: StreamCursor): Generator<{ frame: ReplayFrame; at: StreamCursor }> {
  for (const frame of frames) if (frame.seq > from.seq) yield { frame, at: { seq: frame.seq } };
}

/** The frames after `from`, with each run of text deltas merged into one frame per text, in the order the texts began: a
 * client that speaks replies lets the one that begins last be heard. The frames of a run that holds several texts,
 * written at once, carry a cursor that names the run, so a stream cut between any two of them resumes with exactly the
 * rest. */
function* mergedAfter(frames: Iterable<ReplayFrame>, from: StreamCursor): Generator<{ frame: ReplayFrame; at: StreamCursor }> {
  let texts: MergedText[] = [];
  let openText = new Map<string, MergedText>();
  let runStart = from.seq;
  let runEnd = from.seq;
  let previous = from.seq;

  const endRun = () => {
    const sent = from.run && runStart === from.seq ? from.run.upTo : from.seq;
    const newest = texts.at(-1);
    const run = texts.filter((text) => text.firstSeq > sent).map((text) => (
      { frame: mergedFrame(text), at: text === newest ? { seq: runEnd } : { seq: runStart, run: { end: runEnd, upTo: text.firstSeq } } }
    ));
    texts = [];
    openText = new Map();
    return run;
  };

  for (const frame of frames) {
    if (frame.seq <= from.seq) continue;
    if (from.run && previous <= from.run.end && frame.seq > from.run.end) yield* endRun();
    const event = textDelta(frame);
    if (event) {
      const open = openText.get(event.threadId);
      const continued = open && continues(open.event, event) ? open : undefined;
      if (!texts.length) runStart = previous;
      runEnd = frame.seq;
      if (continued) {
        continued.last = frame;
        continued.event = event;
        continued.delta += event.delta;
      } else {
        const text = { firstSeq: frame.seq, last: frame, event, delta: event.delta };
        texts.push(text);
        openText.set(event.threadId, text);
      }
    } else if (!isEmptySlot(frame)) {
      yield* endRun();
      yield { frame, at: { seq: frame.seq } };
    }
    previous = frame.seq;
  }
  yield* endRun();
}

/** The newest frames for reconnecting streams, oldest first; the newest frame always stays. */
export class ReplayBuffer {
  private readonly slots: Array<ReplayFrame | undefined> = [];
  private readonly pushedAt: number[] = [];
  private head = 0;
  private count = 0;
  private chars = 0;
  private readonly maxFrames: number;
  private readonly maxChars: number;
  private readonly now: () => number;

  constructor(maxFrames = REPLAY_MAX_FRAMES, maxChars = REPLAY_MAX_CHARS, now: () => number = Date.now) {
    this.maxFrames = maxFrames;
    this.maxChars = maxChars;
    this.now = now;
  }

  push(entry: ReplayFrame): void {
    const kept = LIVE_ONLY.has(entry.kind) ? { ...entry, json: null, clientJson: null, payload: null } : entry;
    if (this.count === this.maxFrames) this.dropOldest();
    const slot = (this.head + this.count) % this.maxFrames;
    this.slots[slot] = kept;
    this.pushedAt[slot] = this.now();
    this.count += 1;
    this.chars += retainedChars(kept);
    while (this.count > 1 && this.chars > this.maxChars) this.dropOldest();
  }

  private dropOldest(): void {
    this.chars -= retainedChars(this.slots[this.head]!);
    this.slots[this.head] = undefined;
    this.head = (this.head + 1) % this.maxFrames;
    this.count -= 1;
  }

  /** Whether every frame after `since` is still here, so a stream resuming from it misses nothing. */
  covers(since: number, lastSeq: number): boolean {
    const oldest = this.count ? this.slots[this.head] : undefined;
    return oldest === undefined ? since === lastSeq : oldest.seq <= since + 1;
  }

  private ageOfFirstAfter(seq: number): number {
    for (let at = 0; at < this.count; at++) {
      const slot = (this.head + at) % this.maxFrames;
      if (this.slots[slot]!.seq > seq) return this.now() - this.pushedAt[slot]!;
    }
    return 0;
  }

  /** What a stream that stopped at `from` is sent to catch up; null when it has to load everything again. `jsonFor` is
   * what that stream gets of a frame, null for nothing. Only a `merged` stream gets merged texts and catches up over a
   * long gap: it must hand its cursor back as it came, and may see every conversation. */
  resume(from: StreamCursor, lastSeq: number, merged: boolean, jsonFor: (frame: ReplayFrame) => string | null): ReplaySend[] | null {
    if ((from.run?.end ?? from.seq) > lastSeq || !this.covers(from.seq, lastSeq)) return null;
    const short = lastSeq - from.seq <= REPLAY_SHORT_GAP;
    if (!merged && (!short || from.run)) return null;
    if (!short && this.ageOfFirstAfter(from.seq) > REPLAY_LONG_GAP_MAX_MS) return null;
    const sends: ReplaySend[] = [];
    let bytes = 0;
    for (const { frame, at } of (merged ? mergedAfter : eachAfter)(this, from)) {
      const json = jsonFor(frame);
      if (json === null) continue;
      bytes += Buffer.byteLength(json);
      if (!short && bytes > REPLAY_LONG_GAP_MAX_BYTES) return null;
      sends.push({ kind: frame.kind, json, at });
    }
    return sends;
  }

  *[Symbol.iterator](): Generator<ReplayFrame> {
    for (let at = 0; at < this.count; at++) yield this.slots[(this.head + at) % this.maxFrames]!;
  }
}
