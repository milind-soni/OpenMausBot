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
  /** The same change for streams that take only whole bots, which are not sent the body above; null when it was not built. */
  whole?: FrameBody | null;
}

export const REPLAY_MAX_FRAMES = 500;
/** A bot frame carries every task the bot has, so a few hundred of them can hold hundreds of megabytes. */
export const REPLAY_MAX_CHARS = 8_000_000;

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

/** The newest frames for reconnecting streams, oldest first; the newest frame always stays. */
export class ReplayBuffer {
  private frames: ReplayFrame[] = [];
  private chars = 0;
  private readonly maxFrames: number;
  private readonly maxChars: number;

  constructor(maxFrames = REPLAY_MAX_FRAMES, maxChars = REPLAY_MAX_CHARS) {
    this.maxFrames = maxFrames;
    this.maxChars = maxChars;
  }

  push(entry: ReplayFrame): void {
    const kept = LIVE_ONLY.has(entry.kind) ? { ...entry, json: null, clientJson: null, payload: null } : entry;
    this.frames.push(kept);
    this.chars += retainedChars(kept);
    while (this.frames.length > 1 && (this.frames.length > this.maxFrames || this.chars > this.maxChars)) {
      this.chars -= retainedChars(this.frames.shift()!);
    }
  }

  /** Whether every frame after `since` is still here, so a stream resuming from it misses nothing. */
  covers(since: number, lastSeq: number): boolean {
    const oldest = this.frames[0];
    return oldest === undefined ? since === lastSeq : oldest.seq <= since + 1;
  }

  [Symbol.iterator](): Iterator<ReplayFrame> {
    return this.frames[Symbol.iterator]();
  }
}
