import type { StatementSync } from "node:sqlite";

type Prepare = (sql: string) => StatementSync;

export const PEER_NOTE_HEAD_CHARS = 160;
export const SNIPPET_TOKENS = 48;

export interface RecallWindow {
  sql: string;
  params: number[];
}

export interface RecallRow {
  thread_id: string;
  id: string;
  at: number;
  role: string;
  kind: string;
  from_name: string | null;
  peer_name: string | null;
  sender_id: string | null;
  sender_name: string | null;
  head: string;
  snippet: string;
}

const MATCHING_ROWS =
  "SELECT m.thread_id, m.id, m.at, m.role, m.kind, json_extract(m.json, '$.from.name') AS from_name, " +
  "json_extract(m.json, '$.sender.id') AS sender_id, json_extract(m.json, '$.sender.name') AS sender_name, " +
  `json_extract(m.json, '$.peerAsk.name') AS peer_name, substr(m.text, 1, ${PEER_NOTE_HEAD_CHARS}) AS head, ` +
  `snippet(messages_fts, 0, '[', ']', '…', ${SNIPPET_TOKENS}) AS snippet ` +
  "FROM messages_fts CROSS JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ? AND m.kind IN ('text', 'digest') AND ";
const BEST_FIRST = " ORDER BY (m.kind = 'digest'), bm25(messages_fts), m.at DESC LIMIT ?";
/** A start has read messages_thread_at already. SQLite left to itself takes messages_thread, which is still on the disk then. */
const ownRows = (window: string) =>
  `SELECT o.rowid FROM json_each(?) t CROSS JOIN messages o INDEXED BY messages_thread_at ON o.thread_id = t.value${window}`;

/** Collects the threads' own row numbers first and reads no other bot's message.
 * FTS5 (SQLite 3.53 to 3.54) takes a bare rowid as its own lookup and would run the match once per row number; the unary
 * plus keeps it out. */
export const ownRowsSql = (window = ""): string => `${MATCHING_ROWS}+messages_fts.rowid IN (${ownRows(window)})${BEST_FIRST}`;

export const everyMatchSql = (window = ""): string => `${MATCHING_ROWS}m.thread_id IN (SELECT value FROM json_each(?))${window}${BEST_FIRST}`;

/** Collecting a bot's row numbers first can cost more than the reads it saves once the bot holds a quarter of all rows. */
function ownShare(prepared: Prepare, threads: string, window: RecallWindow): "none" | "few" | "many" {
  const { newest } = prepared("SELECT max(rowid) AS newest FROM messages").get() as { newest: number | null };
  const quarter = Math.ceil((newest ?? 0) / 4);
  const { held } = prepared(`SELECT count(*) AS held FROM (${ownRows(window.sql)} LIMIT ?)`).get(threads, ...window.params, quarter) as { held: number };
  if (held === 0) return "none";
  return held < quarter ? "few" : "many";
}

export function recallRows(prepared: Prepare, match: string, threadIds: readonly string[], window: RecallWindow, limit: number): RecallRow[] {
  const threads = JSON.stringify(threadIds), share = ownShare(prepared, threads, window);
  if (share === "none") return [];
  const sql = share === "few" ? ownRowsSql(window.sql) : everyMatchSql(window.sql);
  return prepared(sql).all(match, threads, ...window.params, limit) as Array<unknown> as RecallRow[];
}

export interface RecallLookup {
  match: string;
  threadIds: readonly string[];
  memoryIds: readonly string[];
  messageLimit: number;
  memoryLimit: number;
}

export function memoryRows(prepared: Prepare, match: string, botId: string, limit: number, mode: "all" | "any") {
  return prepared(
      "SELECT f.path, f.mtime_ms, " +
        `snippet(memory_fts, 0, '[', ']', '…', ${SNIPPET_TOKENS}) AS snippet ` +
        "FROM memory_fts JOIN memory_files f ON f.rowid = memory_fts.rowid " +
        "WHERE memory_fts MATCH ? AND f.bot_id = ? " +
        (mode === "any" ? "AND f.path NOT IN ('MEMORY.md', 'memory/archive.md') AND f.path NOT LIKE 'memory/log/%' " : "") +
        "ORDER BY bm25(memory_fts), f.mtime_ms DESC LIMIT ?",
    )
    // SAFETY: the SELECT names exactly these three columns; snippet() is never null
    .all(match, botId, limit) as Array<{ path: string; mtime_ms: number; snippet: string }>;
}

export function lookupRows(prepared: Prepare, input: RecallLookup) {
  const memory = input.memoryIds.map(id => {
    try { return memoryRows(prepared, input.match, id, input.memoryLimit, "any"); }
    catch { return []; }
  });
  let messages: RecallRow[] = [];
  if (input.threadIds.length) {
    try { messages = recallRows(prepared, input.match, input.threadIds, { sql: "", params: [] }, input.messageLimit); }
    catch { return { messages, memory }; }
  }
  return { messages, memory };
}

export type LookupRows = ReturnType<typeof lookupRows>;
