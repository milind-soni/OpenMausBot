// The queue a deleted conversation's content will be removed from in the background
// (docs/design/threads-in-sqlite.md, section 13, "Delete").
//
// Only the table exists. Nothing writes a row, nothing reads one, and no job runs: a delete still removes the whole
// transcript in its own transaction, as before. The table is made now so that the release which adds the job finds it
// in every messages.db, and an older release that opens the file ignores it. The rules the job must follow are in the
// design document under "The purge job's contract".
import type { DatabaseSync } from "node:sqlite";

/** In messages.db, beside the content it names, so a restore of that file carries its own queue. */
export const THREAD_PURGES_TABLE = "thread_purges";

/** Additive and safe to repeat. `user_version` is not changed. */
export function ensureThreadPurges(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${THREAD_PURGES_TABLE} (
      thread_id TEXT PRIMARY KEY,
      requested_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    );
  `);
}
