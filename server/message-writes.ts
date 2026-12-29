import type { Message } from "./store.ts";
import { cjkSearchText } from "./cjk-search.ts";

// INSERT OR REPLACE skips the delete trigger (SQLite fires it only with recursive triggers on), so upsert to keep FTS in step.
export const UPSERT_MESSAGE =
  "INSERT INTO messages (thread_id, id, at, role, kind, text, json, search_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(thread_id, id) DO UPDATE SET at = excluded.at, role = excluded.role, kind = excluded.kind, " +
  "text = excluded.text, json = excluded.json, search_text = excluded.search_text";
export const messageRow = (threadId: string, message: Message) =>
  [threadId, message.id, message.at, message.role, message.kind, message.text ?? null, JSON.stringify(message), cjkSearchText(message.text)] as const;

export const UPDATE_MESSAGE =
    "UPDATE messages SET at = ?, role = ?, kind = ?, text = ?, json = ?, search_text = ? " +
    "WHERE thread_id = ? AND id = ? AND (at IS NOT ? OR role IS NOT ? OR kind IS NOT ? OR text IS NOT ? OR json IS NOT ? OR search_text IS NOT ?)";

// Each message row's JSON as message-db.ts writes it, for a reader that must not miss a row written while it reads the
// table in slices (attachment-references.ts). Listeners run inside the write and must be quick; one that throws is ignored.
type Listener = (json: string) => void;

const listeners = new Set<Listener>();

/** Calls `listener` with the JSON of every message row written from now until the returned stop is called. */
export function watchMessageWrites(listener: Listener): () => void {
  const own: Listener = (json) => listener(json);
  listeners.add(own);
  return () => { listeners.delete(own); };
}

export function messageWritten(json: string): void {
  for (const listener of listeners) {
    try { listener(json); } catch { /* a watcher's failure never fails the write */ }
  }
}
