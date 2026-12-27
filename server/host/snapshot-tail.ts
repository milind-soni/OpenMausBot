import { peerLine } from "../../src/lib/peer-message.ts";
import { isReceipt } from "../../src/lib/receipts.ts";
import type { MessagePage } from "../routes/threads.ts";
import { approxBytes } from "../thread-cache.ts";

type Row = { id: string; role?: string; kind?: string; text?: string; tool?: unknown; parentId?: string | null };

/** The branch a client draws, oldest first: the chain up from the active leaf, or every row when the leaf is not held. */
function branchOf(rows: readonly Row[], leafId: string | null | undefined): readonly Row[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  if (!leafId || !byId.has(leafId)) return rows;
  const path: Row[] = [];
  for (let row = byId.get(leafId); row; row = row.parentId ? byId.get(row.parentId) : undefined) path.push(row);
  return path.reverse();
}

const isPerson = (row: Row) => row.role === "user" && !peerLine(row as Parameters<typeof peerLine>[0]);
const notReceipt = (row: Row) => !isReceipt({ kind: row.kind ?? "" });
const previewable = (row: Row) => notReceipt(row) && row.kind !== "screen";

/**
 * Where in `rows` each line lies that a client reads from a conversation it is not showing (-1 when `rows` has none):
 * the sidebar preview's newest line and the line it quotes, the newest person-role line and tool step, the newest
 * non-receipt of the rows and of the branch (the sidebar mascot and its failed mark), the active leaf, and the end of
 * every other branch (where another client switching branches moves the leaf). Apart from them the person's last line,
 * `person`: the unread divider goes after it or after the read cursor, whichever is later.
 */
function readLines(rows: readonly Row[], branch: readonly Row[], leafId: string | null | undefined, at: ReadonlyMap<string, number>): { person: number; others: number[] } {
  const newest = (from: readonly Row[], test: (row: Row) => boolean) => {
    const row = from.findLast(test);
    return row ? at.get(row.id)! : -1;
  };
  const onBranch = new Set(branch);
  const parents = new Set(rows.map((row) => row.parentId));
  const otherEnds = rows.flatMap((row, index) => onBranch.has(row) || parents.has(row.id) ? [] : [index]);
  return {
    person: newest(branch, isPerson),
    others: [
      newest(branch, previewable),
      newest(branch, (row) => row.role === "user" || (previewable(row) && row.kind !== "activity")),
      newest(rows, (row) => row.role === "user"),
      newest(rows, (row) => row.kind === "activity" && Boolean(row.tool)),
      newest(rows, notReceipt),
      newest(branch, notReceipt),
      leafId ? at.get(leafId) ?? -1 : -1,
      ...otherEnds,
    ],
  };
}

/**
 * A conversation's newest rows for clients that are not showing it: at least `floor`, and back far enough that every
 * line a client reads from it is the one it would read from the newest `limit` rows. Worked out once for everybody who
 * sees the conversation: how far back it goes differs only by how far each of them has read.
 */
export class HeldTail<P extends MessagePage = MessagePage> {
  private readonly floor: number;
  private readonly limit: number;
  /** The newest rows from `from` on, counted from the oldest of the newest `limit`. */
  private readonly page: P;
  private readonly from: number;
  /** Where the tail begins for who has read up to one of these messages. */
  private readonly starts = new Map<string, number>();
  /** Where it begins for everybody else. */
  private readonly start: number;
  private counted = 0;

  /** `page` is the newest `limit` rows; of them it keeps what most need, and further back only as far as this reader does. */
  constructor(page: P, floor: number, limit: number, cursorId?: string) {
    const rows = page.messages as Row[];
    const at = new Map(rows.map((row, index) => [row.id, index]));
    const branch = branchOf(rows, page.activeLeafId);
    const { person, others } = readLines(rows, branch, page.activeLeafId, at);
    const shared = Math.min(Math.max(0, rows.length - floor), ...others.filter((index) => index >= 0));
    this.start = person < 0 ? shared : Math.min(shared, person);
    for (const { id } of branch) {
      const index = at.get(id)!, start = Math.min(shared, index);
      if (index > person && start !== this.start) this.starts.set(id, start);
    }
    this.floor = floor;
    this.limit = limit;
    this.from = Math.min(this.start, this.startFor(cursorId));
    this.page = { ...page, messages: page.messages.slice(this.from) };
  }

  /** About what it holds, as approxBytes counts it. */
  get bytes(): number {
    return this.counted ||= 200 + approxBytes(this.page.messages) + this.starts.size * 50;
  }

  /** The tail for who has read up to this message; undefined when it goes further back than what is kept, or was asked
   * for otherwise. */
  shownTo(cursorId: string | undefined, floor: number, limit: number): P | undefined {
    const start = this.startFor(cursorId);
    if (floor !== this.floor || limit !== this.limit || start < this.from) return undefined;
    return { ...this.page, messages: this.page.messages.slice(start - this.from), ...(start ? { hasMore: true } : {}) };
  }

  private startFor(cursorId: string | undefined): number {
    return this.starts.get(cursorId ?? "") ?? this.start;
  }
}

/** Where tails are kept for the next reader: while the conversation is not loaded and nothing about it changes (thread-cache.ts). */
interface Tails<P extends MessagePage> {
  keptTail(threadId: string): HeldTail<P> | undefined;
  keepTail(threadId: string, tail: HeldTail<P>): void;
}

/** {@link HeldTail} for one reader, read only when it is not kept. */
export function heldTail<P extends MessagePage>(read: (limit: number) => P, floor: number, limit: number, cursorId?: string, kept?: { tails: Tails<P>; threadId: string }): P {
  const shown = kept?.tails.keptTail(kept.threadId)?.shownTo(cursorId, floor, limit);
  if (shown) return shown;
  const tail = new HeldTail(read(limit), floor, limit, cursorId);
  kept?.tails.keepTail(kept.threadId, tail);
  return tail.shownTo(cursorId, floor, limit)!;
}
