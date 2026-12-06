// Which conversations' messages name a stored upload (message-db.ts threadsReferencing). Asking SQLite once per name
// (instr over every row's JSON) is a full read of messages.db per name, on the main thread: a 740k-row install held its
// server for 79 s per refused hand-off file. This in-memory index answers the question per name without
// reading any row.
//
// saveFile/saveImage/saveAudio only ever store `${uuid}${extension}`, so every name these queries ask for is one shape:
// a lowercase uuid with an extension. threadsFor answers only that shape; anything else falls back to the SQL scan in
// message-db.ts, which is the answer instr gives. Exactness rule: a name is indexed where it appears in a row's JSON as
// a whole token (the character after the extension is not alphanumeric, as it never is in a path the server writes).
// instr also matches a name inside a longer token (its ".png" inside a ".png2"); no reference the server writes does
// that, so a lookup sees every row instr would.
//
// The index is built in slices of rows in rowid order: all at once on the first uuid-shaped query, or by `ready()`, which
// lets the server answer between slices and that query then finds it built. While a build runs, a row written goes
// through written as after it (a slice that reaches that row later reads what was written); row removals through
// threadsDeleted. A reopened database resets the index and stops a build, and the next query rebuilds it from the rows
// that are there then.
import type { StatementSync } from "node:sqlite";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

/** A name saveFile/saveImage/saveAudio store: `${uuid}${extension}`. Uppercase uuids (a client may send one) never
 * match here and take the scan, where instr is case-exact too. */
export const STORED_UPLOAD_NAME = new RegExp(`^${UUID}\\.[A-Za-z0-9]{1,10}$`);

const NAME_IN_JSON = new RegExp(`(?<![0-9A-Za-z])${UUID}\\.[A-Za-z0-9]{1,10}(?![A-Za-z0-9])`, "g");

const ROWS_SQL = "SELECT rowid, thread_id, id, json FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?";
/** Rows per build slice: one never holds a large transcript's JSON in memory at once, and a build that yields between
 * slices holds the server about 100 ms at most on an eighth of a core. */
const ROWS_PER_PASS = 128;

export interface AttachmentNameRow { rowid: number; thread_id: string; id: string; json: string }
export type AttachmentNameRows = (after: number, limit: number) => readonly AttachmentNameRow[];

export interface AttachmentNameIndex {
  /** Records the names `json` holds now, replacing what this row held before. Nothing until the first build. */
  written(threadId: string, messageId: string, json: string): void;
  /** Forgets every row of the threads given. */
  threadsDeleted(threadIds: readonly string[]): void;
  /** The threads whose messages name `name`, a stored upload name; builds the index first, or the rest of it. */
  threadsFor(name: string): string[];
  /** Builds the index, yielding between slices; null when it is built. */
  ready(): Promise<void> | null;
  /** Forgets everything; the next query rebuilds from the rows that are there then. */
  reset(): void;
  /** Builds so far. */
  readonly builds: number;
}

export function createAttachmentNameIndex(deps: { prepare: (sql: string) => StatementSync }): AttachmentNameIndex {
  /** name → threadId → the message ids of that thread that hold the name. */
  const byName = new Map<string, Map<string, Set<string>>>();
  /** threadId → messageId → the names that message holds. */
  const byThread = new Map<string, Map<string, ReadonlySet<string>>>();
  let built = false;
  let builds = 0;
  /** A build under way: the last rowid it read, the statement it reads with, and the background run, if one is going. */
  let building: { after: number; first: StatementSync | undefined; running: Promise<void> | null } | null = null;

  function namesIn(json: string): ReadonlySet<string> {
    const found = new Set<string>();
    for (const match of json.matchAll(NAME_IN_JSON)) found.add(match[0]);
    return found;
  }

  function drop(threadId: string, messageId: string, names: ReadonlySet<string>): void {
    for (const name of names) {
      const threads = byName.get(name)!;
      const messages = threads.get(threadId)!;
      messages.delete(messageId);
      if (!messages.size) threads.delete(threadId);
      if (!threads.size) byName.delete(name);
    }
  }

  function record(threadId: string, messageId: string, names: ReadonlySet<string>): void {
    const thread = byThread.get(threadId);
    const previous = thread?.get(messageId);
    if (previous) drop(threadId, messageId, previous);
    if (!names.size) {
      if (previous) {
        thread!.delete(messageId);
        if (!thread!.size) byThread.delete(threadId);
      }
      return;
    }
    const messages = thread ?? new Map<string, ReadonlySet<string>>();
    if (!thread) byThread.set(threadId, messages);
    messages.set(messageId, names);
    for (const name of names) {
      let threads = byName.get(name);
      if (!threads) byName.set(name, threads = new Map());
      let ids = threads.get(threadId);
      if (!ids) threads.set(threadId, ids = new Set());
      ids.add(messageId);
    }
  }

  /** One slice of the build under way; false once there is nothing left to read. */
  function step(build: NonNullable<typeof building>): boolean {
    const statement = deps.prepare(ROWS_SQL);
    // Another statement is another connection: messages.db was reopened, so the build starts over on what is there now.
    if ((build.first ??= statement) !== statement) {
      byName.clear();
      byThread.clear();
      Object.assign(build, { after: 0, first: statement });
    }
    const slice = statement.all(build.after, ROWS_PER_PASS) as unknown as AttachmentNameRow[];
    if (!slice.length) {
      building = null;
      built = true;
      builds++;
      return false;
    }
    for (const row of slice) record(row.thread_id, row.id, namesIn(row.json));
    build.after = slice[slice.length - 1]!.rowid;
    return true;
  }

  function begin(): NonNullable<typeof building> {
    if (building) return building;
    byName.clear();
    byThread.clear();
    return building = { after: 0, first: undefined, running: null };
  }

  function build(): void {
    const current = begin();
    while (building === current && step(current));
  }

  async function buildYielding(current: NonNullable<typeof building>): Promise<void> {
    while (building === current && step(current)) await new Promise((resolve) => setImmediate(resolve));
  }

  return {
    written(threadId, messageId, json) {
      if (!built && !building) return;
      record(threadId, messageId, namesIn(json));
    },
    threadsDeleted(threadIds) {
      if (!built && !building) return;
      for (const threadId of threadIds) {
        const thread = byThread.get(threadId);
        if (!thread) continue;
        for (const [messageId, names] of thread) drop(threadId, messageId, names);
        byThread.delete(threadId);
      }
    },
    threadsFor(name) {
      if (!built) build();
      return [...(byName.get(name)?.keys() ?? [])];
    },
    ready() {
      if (built) return null;
      const current = begin();
      // A failed slice leaves the build to the query, which fails or builds as it would have without this.
      return current.running ??= buildYielding(current).catch(() => {});
    },
    reset() {
      built = false;
      building = null;
      byName.clear();
      byThread.clear();
    },
    get builds() { return builds; },
  };
}
