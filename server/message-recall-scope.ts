import type { StatementSync } from "node:sqlite";

const ROWS_IN_THREADS = "SELECT rowid FROM messages WHERE thread_id IN (SELECT value FROM json_each(?))";

/** Takes the thread ids as one JSON array. Without the unary +, SQLite may run the FTS5 match again for every listed rowid. */
export const MATCHES_IN_THREADS = ` AND +messages_fts.rowid IN (${ROWS_IN_THREADS})`;

const LARGEST_LISTED_SHARE = 8;

/** Listing the threads' rows beats reading each matching message only for a small part of the table and a common match. */
export function listingThreadsIsCheaper(prepare: (sql: string) => StatementSync, match: string, threadsJson: string): boolean {
  // SAFETY: each SELECT returns one row with this one integer column
  const count = (sql: string, ...params: (string | number)[]) => (prepare(sql).get(...params) as { n: number }).n;
  const most = count(`SELECT coalesce(max(rowid), 0) / ${LARGEST_LISTED_SHARE} AS n FROM messages`);
  const listed = count(`SELECT count(*) AS n FROM (${ROWS_IN_THREADS} LIMIT ?)`, threadsJson, most);
  return listed < most && count("SELECT EXISTS (SELECT 1 FROM messages_fts WHERE messages_fts MATCH ? LIMIT 1 OFFSET ?) AS n", match, listed) === 1;
}
