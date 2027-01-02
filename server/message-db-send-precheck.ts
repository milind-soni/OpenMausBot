import type { DatabaseSync } from "node:sqlite";

import type { Message } from "./store.ts";

/** Partial indexes for cold-thread send prechecks (sendId idempotency and undelivered app context). */
export const SEND_PRECHECK_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS messages_thread_send_id ON messages(thread_id, json_extract(json, '$.sendId'), at) WHERE json_extract(json, '$.sendId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS messages_thread_app ON messages(thread_id, at) WHERE kind = 'app';
`;

export const READ_MESSAGE_BY_SEND_ID_SQL =
  "SELECT json FROM messages WHERE thread_id = ? AND json_extract(json, '$.sendId') IS NOT NULL AND json_extract(json, '$.sendId') = ? ORDER BY at ASC, rowid ASC LIMIT 1";

export const READ_THREAD_APP_MESSAGES_SQL =
  "SELECT json FROM messages WHERE thread_id = ? AND kind = 'app' ORDER BY at ASC, rowid ASC";

export function readMessageBySendIdOn(
  prepare: (sql: string) => ReturnType<DatabaseSync["prepare"]>,
  threadId: string,
  sendId: string,
): Message | null {
  const row = prepare(READ_MESSAGE_BY_SEND_ID_SQL).get(threadId, sendId) as { json: string } | undefined;
  if (!row) return null;
  try { return JSON.parse(row.json) as Message; } catch { return null; }
}

export function readThreadAppMessagesOn(
  prepare: (sql: string) => ReturnType<DatabaseSync["prepare"]>,
  threadId: string,
): Message[] {
  const rows = prepare(READ_THREAD_APP_MESSAGES_SQL).all(threadId) as Array<{ json: string }>;
  const messages: Message[] = [];
  for (const row of rows) {
    try { messages.push(JSON.parse(row.json) as Message); } catch {}
  }
  return messages;
}
