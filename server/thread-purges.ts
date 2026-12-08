// Background transcript & file purge queue for deleted conversations (docs/design/threads-in-sqlite.md, section 13).
// Before every SQL statement, verifies synchronously that the thread is still deleted. If the thread came back
// (restore, merge, or failed registry save), the queue row is dropped and nothing more is removed.
import type { DatabaseSync } from "node:sqlite";

export const THREAD_PURGES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS thread_purges (
    thread_id TEXT PRIMARY KEY,
    requested_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  );
`;

export const DEFAULT_PURGE_BATCH_SIZE = 200;

export interface ThreadPurgeEntry {
  threadId: string;
  requestedAt: number;
  attempts: number;
}

export interface ThreadPurgeStepResult {
  threadId: string;
  outcome: "batch" | "purged" | "restored" | "idle";
  messagesRemoved: number;
}

export interface ThreadPurgeJobOptions {
  db(): DatabaseSync;
  /** Synchronous check before every statement: true only while the thread is still deleted in the registry. */
  stillDeleted(threadId: string): boolean;
  /** Removes any on-disk files/attachments exclusive to the thread after its DB rows are gone. */
  removeThreadFiles?(threadId: string): void;
  /** Called once all content for `threadId` has been purged (e.g. to scrub the flipped tombstone record). */
  onPurged?(threadId: string): void;
  batchSize?: number;
}

export function enqueueThreadPurgesOn(db: DatabaseSync, threadIds: readonly string[], requestedAt = Date.now()): void {
  if (threadIds.length === 0) return;
  const stmt = db.prepare("INSERT OR IGNORE INTO thread_purges(thread_id, requested_at, attempts) VALUES (?, ?, 0)");
  for (const id of threadIds) stmt.run(id, requestedAt);
}

export function clearThreadPurgeOn(db: DatabaseSync, threadId: string): void {
  db.prepare("DELETE FROM thread_purges WHERE thread_id = ?").run(threadId);
}

export function listPendingPurgesOn(db: DatabaseSync, limit = 50): ThreadPurgeEntry[] {
  const rows = db.prepare("SELECT thread_id, requested_at, attempts FROM thread_purges ORDER BY requested_at ASC LIMIT ?")
    .all(limit) as Array<{ thread_id: string; requested_at: number; attempts: number }>;
  return rows.map((r) => ({ threadId: r.thread_id, requestedAt: r.requested_at, attempts: r.attempts }));
}

export interface ThreadPurgeJob {
  /** Runs one bounded step (at most `batchSize` message rows of one queued thread). Synchronous, safe to call repeatedly. */
  step(): ThreadPurgeStepResult;
  /** Schedules stepping on setImmediate until the queue is empty or stopped. */
  kick(): void;
  stop(): void;
  pendingCount(): number;
}

export function createThreadPurgeJob(options: ThreadPurgeJobOptions): ThreadPurgeJob {
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_PURGE_BATCH_SIZE);
  let timer: ReturnType<typeof setImmediate> | null = null;
  let stopped = false;

  const step = (): ThreadPurgeStepResult => {
    const conn = options.db();
    const head = conn.prepare("SELECT thread_id FROM thread_purges ORDER BY requested_at ASC LIMIT 1")
      .get() as { thread_id?: string } | undefined;
    const threadId = head?.thread_id;
    if (!threadId) return { threadId: "", outcome: "idle", messagesRemoved: 0 };

    // Re-check before removing any messages.
    if (!options.stillDeleted(threadId)) {
      clearThreadPurgeOn(conn, threadId);
      return { threadId, outcome: "restored", messagesRemoved: 0 };
    }

    conn.prepare("UPDATE thread_purges SET attempts = attempts + 1 WHERE thread_id = ?").run(threadId);

    // Delete up to `batchSize` message rows for this thread in one bounded statement.
    const batchRows = conn.prepare("SELECT rowid FROM messages WHERE thread_id = ? LIMIT ?")
      .all(threadId, batchSize) as Array<{ rowid: number }>;

    if (batchRows.length > 0) {
      if (!options.stillDeleted(threadId)) {
        clearThreadPurgeOn(conn, threadId);
        return { threadId, outcome: "restored", messagesRemoved: 0 };
      }
      const delMsg = conn.prepare("DELETE FROM messages WHERE rowid = ? AND thread_id = ?");
      conn.exec("BEGIN IMMEDIATE");
      try {
        for (const row of batchRows) {
          if (!options.stillDeleted(threadId)) {
            conn.exec("ROLLBACK");
            clearThreadPurgeOn(conn, threadId);
            return { threadId, outcome: "restored", messagesRemoved: 0 };
          }
          delMsg.run(row.rowid, threadId);
        }
        conn.exec("COMMIT");
      } catch (error) {
        try { conn.exec("ROLLBACK"); } catch {}
        throw error;
      }
      // If a full batch was removed, yield to the event loop and continue on the next turn.
      if (batchRows.length >= batchSize) {
        return { threadId, outcome: "batch", messagesRemoved: batchRows.length };
      }
    }

    // No messages left; re-check before removing auxiliary rows and files.
    if (!options.stillDeleted(threadId)) {
      clearThreadPurgeOn(conn, threadId);
      return { threadId, outcome: "restored", messagesRemoved: batchRows.length };
    }

    conn.exec("BEGIN IMMEDIATE");
    try {
      for (const sql of [
        "DELETE FROM chat_followups WHERE thread_id = ?",
        "DELETE FROM thread_state WHERE thread_id = ?",
        "DELETE FROM notification_log WHERE thread_id = ?",
      ]) {
        if (!options.stillDeleted(threadId)) {
          conn.exec("ROLLBACK");
          clearThreadPurgeOn(conn, threadId);
          return { threadId, outcome: "restored", messagesRemoved: batchRows.length };
        }
        conn.prepare(sql).run(threadId);
      }
      conn.prepare("DELETE FROM thread_purges WHERE thread_id = ?").run(threadId);
      conn.exec("COMMIT");
    } catch (error) {
      try { conn.exec("ROLLBACK"); } catch {}
      throw error;
    }

    if (options.stillDeleted(threadId)) {
      try { options.removeThreadFiles?.(threadId); } catch {}
      options.onPurged?.(threadId);
    }
    return { threadId, outcome: "purged", messagesRemoved: batchRows.length };
  };

  const schedule = () => {
    if (stopped || timer) return;
    timer = setImmediate(() => {
      timer = null;
      if (stopped) return;
      try {
        const result = step();
        if (result.outcome !== "idle") schedule();
      } catch (error) {
        console.error(`[thread-purges] purge step failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    timer.unref?.();
  };

  return {
    step,
    kick: () => { stopped = false; schedule(); },
    stop: () => { stopped = true; if (timer) { clearImmediate(timer); timer = null; } },
    pendingCount: () => Number((options.db().prepare("SELECT COUNT(*) AS n FROM thread_purges").get() as { n: number }).n),
  };
}
