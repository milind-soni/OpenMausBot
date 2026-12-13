// The notification log's table in messages.db, as message-db.ts makes it when it opens the file.
import type { DatabaseSync } from "node:sqlite";

/** Additive and safe to repeat: the table and its index when missing, then each column a later release added. */
export function ensureNotificationLog(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notification_log (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      bot_name TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      group_id TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      avatar_url TEXT,
      read INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS notification_log_at ON notification_log(at);
  `);
  const columns = db.prepare("PRAGMA table_info(notification_log)").all() as Array<{ name: string }>;
  for (const added of ["for_person", "read_by", "cleared_by"]) {
    if (!columns.some((column) => column.name === added)) db.exec(`ALTER TABLE notification_log ADD COLUMN ${added} TEXT`);
  }
}
