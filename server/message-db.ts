import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { DATA_DIR } from "./config.ts";
import { peerProvenanceAuthor, type WorkOrigin } from "./peer-provenance.ts";
import type { ResolvedSender, SteerQueueReason } from "../shared/wire.ts";
import type { Message } from "./store.ts";
import type { UsageTrigger } from "./usage-ledger.ts";
import { BOT_TEXT_MESSAGE_INDEXES_SQL } from "./message-db-bot-text-indexes.ts";
import { GOAL_MESSAGE_INDEXES_SQL } from "./message-db-goals.ts";
import { ensureMemoryIndex } from "./message-db-memory-index.ts"; import { createAttachmentNameIndex, STORED_UPLOAD_NAME } from "./message-db-attachment-names.ts";
import { cjkSearchText, cjkTokenParts, ensureSearchIndex, ftsPhrase, hasCjk, withoutSearchMarks } from "./cjk-search.ts";
import { attentionSelect } from "./message-db-attention.ts";
import { ensureNotificationLog } from "./message-db-notification-schema.ts";
import { ensureThreadPurges } from "./thread-purges.ts";
import { MessageSearchWorker } from "./message-search-worker.ts"; import { messageWritten } from "./message-writes.ts";
import { searchMessagesInDatabase, type SearchHit } from "./message-search-query.ts";
import type { Notification, NotificationLogEntry } from "../shared/notification.ts";
export type { SearchHit } from "./message-search-query.ts";
export { workingGoalRunMessages } from "./message-db-goals.ts";

const DB_FILE = () => join(DATA_DIR, "messages.db");
/** The rows the Today page reads, and among them the failed tool calls. JSON.stringify escapes every quote inside a
 * string value, so a stored row holds the bare text "ok":false only as a real key. */
const WORK_KINDS = "kind IN ('activity', 'digest', 'options')";
const OPEN_SUBAGENT = "kind = 'subagent' AND json_extract(json, '$.subagent.status') = 'running'";
const CARD_KINDS = "kind IN ('secret', 'signin', 'connector')";
/** A routine's report that ended on a NEEDS INPUT question (automation-reports.ts): no card, yet it waits on the person. */
const ROUTINE_ASK = "kind = 'text' AND json_extract(json, '$.automation.needsYou') IS NOT NULL AND json_extract(json, '$.automation.copyOf') IS NULL";
const FAILED_CALL = "kind = 'activity' AND instr(json, '\"ok\":false') > 0";
/** The rows that order the thread list and the time each one counts at. SQLite uses messages_thread_order only for a
 * statement whose WHERE and MAX repeat these texts exactly. */
export const ORDERING_ROW = "((role = 'user' AND json_extract(json, '$.peerAsk') IS NULL) OR (role = 'bot' AND kind = 'text' AND (json_extract(json, '$.turnTerminal') = 1 OR json_extract(json, '$.turnId') IS NULL)))";
const ORDERING_AT = "COALESCE(json_extract(json, '$.turnCompletedAt'), at)";

let handle: DatabaseSync | null = null;
let handlePath: string | null = null;
let handleCheckedAt = 0;
let statements = new Map<string, StatementSync>();
/** SQLite keeps writing to a database file deleted under it without an error, so the file is looked for again this often. */
const FILE_RECHECK_MS = 1_000;
let searchWorker: MessageSearchWorker | null = null;
let closingSearch: Promise<void> = Promise.resolve();

function open(): DatabaseSync {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const file = DB_FILE();
  // Transcripts are private: owner-only mode, also repairing an existing file's permissive umask.
  closeSync(openSync(file, "a", 0o600));
  try {
    chmodSync(file, 0o600);
  } catch {}
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 67108864; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384");
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      json TEXT NOT NULL,
      PRIMARY KEY (thread_id, id)
    );
    CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
    -- The primary key has no time column, so newest-per-thread reads need this index.
    CREATE INDEX IF NOT EXISTS messages_thread_at ON messages(thread_id, at);
    -- Partial, so no other query's plan can move onto them: only a statement that repeats the WHERE may use one.
    ${BOT_TEXT_MESSAGE_INDEXES_SQL}
    CREATE INDEX IF NOT EXISTS messages_thread_order ON messages(thread_id, ${ORDERING_AT}) WHERE ${ORDERING_ROW};
    CREATE INDEX IF NOT EXISTS messages_work_at ON messages(kind, at) WHERE ${WORK_KINDS};
    CREATE INDEX IF NOT EXISTS messages_cards_at ON messages(kind, at) WHERE ${CARD_KINDS};
    CREATE INDEX IF NOT EXISTS messages_failed_at ON messages(at) WHERE ${FAILED_CALL};
    ${GOAL_MESSAGE_INDEXES_SQL}
    -- For the periodic scans, whose WHERE clauses no index above repeats.
    CREATE INDEX IF NOT EXISTS messages_app ON messages(at) WHERE kind = 'app';
    CREATE INDEX IF NOT EXISTS messages_routine_asks ON messages(at) WHERE ${ROUTINE_ASK};
    CREATE INDEX IF NOT EXISTS messages_open_rescue ON messages(at) WHERE kind = 'activity' AND json_extract(json, '$.tool.rescue') IS NOT NULL AND json_extract(json, '$.tool.rescue.settled') IS NULL AND json_extract(json, '$.tool.rescue.over') IS NULL;
    CREATE INDEX IF NOT EXISTS messages_open_subagent ON messages(at) WHERE ${OPEN_SUBAGENT};
    CREATE TABLE IF NOT EXISTS thread_state (
      thread_id TEXT PRIMARY KEY,
      active_leaf_id TEXT
    );
    CREATE TABLE IF NOT EXISTS chat_followups (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      send_id TEXT,
      status TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_followups_receipt ON chat_followups(kind, owner_id, thread_id, send_id);
    CREATE TABLE IF NOT EXISTS command_receipts (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      at INTEGER NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY (kind, key)
    );
  `);
  ensureNotificationLog(db);
  ensureThreadPurges(db);
  ensureRecallIndex(db);
  ensureMemoryIndex(db);
  return db;
}

export function describeMissingFts5(error: unknown): Error | null {
  const message = error instanceof Error ? error.message : String(error);
  if (!/no such module:\s*fts5/i.test(message)) return null;
  return new Error(
    `OpenMausBot needs SQLite with FTS5, which is built into Node 24 and newer (and into the app). ` +
    `This Node (${process.version}) has none: install Node 24 or newer. (${message})`,
  );
}

function ensureRecallIndex(db: DatabaseSync): void {
  try {
    ensureSearchIndex(db, { table: "messages", fts: "messages_fts", view: "messages_search", triggerPrefix: "messages_fts" });
  } catch (error) {
    throw describeMissingFts5(error) ?? error;
  }
}

// INSERT OR REPLACE skips the delete trigger (SQLite fires it only with recursive triggers on), so upsert to keep FTS in step.
const UPSERT_MESSAGE =
  "INSERT INTO messages (thread_id, id, at, role, kind, text, json, search_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(thread_id, id) DO UPDATE SET at = excluded.at, role = excluded.role, kind = excluded.kind, " +
  "text = excluded.text, json = excluded.json, search_text = excluded.search_text";
const messageRow = (threadId: string, message: Message) =>
  [threadId, message.id, message.at, message.role, message.kind, message.text ?? null, JSON.stringify(message), cjkSearchText(message.text)] as const;

const ACTIVE_LEAF = "SELECT active_leaf_id FROM thread_state WHERE thread_id = ?";
function db(): DatabaseSync {
  const file = DB_FILE();
  if (handle && handlePath === file && Date.now() - handleCheckedAt < FILE_RECHECK_MS) return handle;
  if (handle && handlePath === file && existsSync(file)) {
    handleCheckedAt = Date.now();
    return handle;
  }
  try {
    handle?.close();
  } catch {}
  statements = new Map();
  handle = open(); attachmentNameIndex.reset();
  handlePath = file;
  handleCheckedAt = Date.now();
  return handle;
}

/** One prepared statement per SQL text for the life of the open database. A connection db() has since replaced (its file
 * went, or the data folder moved) prepares its own, uncached: a cached one would run on the other database. */
export function preparedOn(database: DatabaseSync, sql: string): StatementSync {
  if (database !== handle) return database.prepare(sql);
  let statement = statements.get(sql);
  if (!statement) statements.set(sql, statement = database.prepare(sql));
  return statement;
}
export function prepared(sql: string): StatementSync { return preparedOn(db(), sql); }

let transactionDepth = 0;
function transaction<T>(fn: (database: DatabaseSync) => T): T {
  const database = db();
  if (transactionDepth > 0) {
    const savepoint = `command_${transactionDepth}`;
    database.exec(`SAVEPOINT ${savepoint}`);
    transactionDepth += 1;
    try {
      const result = fn(database);
      database.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      attachmentNameIndex.reset();
      database.exec(`ROLLBACK TO ${savepoint}`);
      database.exec(`RELEASE ${savepoint}`);
      throw error;
    } finally { transactionDepth -= 1; }
  }
  database.exec("BEGIN IMMEDIATE");
  transactionDepth = 1;
  try {
    const result = fn(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    attachmentNameIndex.reset();
    database.exec("ROLLBACK");
    throw error;
  } finally {
    transactionDepth = 0;
  }
}

export interface FollowupPayload {
  text: string;
  directSteer?: true;
  prompt?: string;
  replyToId?: string;
  sendId?: string;
  dataContext?: Message["dataContext"];
  reason?: SteerQueueReason;
  blockedBy?: "images";
  unattended?: boolean;
  peerAsk?: Message["peerAsk"];
  mode?: "chat" | "goal";
  via?: "api" | "call";
  callId?: string;
  fromApp?: Message["fromApp"];
  pointedRefs?: Message["pointed"];
  sender?: ResolvedSender;
  trigger?: UsageTrigger;
  origin?: WorkOrigin;
  queuedAt?: number;
  rowId?: string; mentions?: string[]; widgetPress?: Message["widgetPress"]; tagAnswers?: true; meetingId?: string;
}
export type FollowupStatus = "pending" | "dispatching" | "interrupted" | "cancelled";
export interface ChatFollowup {
  id: string;
  kind: "bot" | "channel" | "aside";
  ownerId: string;
  threadId: string;
  status: FollowupStatus;
  payload: FollowupPayload;
}

/** A 202/cancel/dispatch claim must reach disk (FULL sync) before its result is published. */
export function writeFollowups(write: (connection: DatabaseSync) => void): void {
  const connection = db();
  connection.exec("PRAGMA synchronous = FULL");
  try {
    connection.exec("BEGIN IMMEDIATE");
    try { write(connection); connection.exec("COMMIT"); }
    catch (error) { attachmentNameIndex.reset(); connection.exec("ROLLBACK"); throw error; }
  } finally { connection.exec("PRAGMA synchronous = NORMAL"); }
}

export interface StoredCommandReceipt {
  kind: string;
  key: string;
  at: number;
  result: string;
}

export function readCommandReceipt(kind: string, key: string): StoredCommandReceipt | null {
  const row = prepared("SELECT kind, key, at, result FROM command_receipts WHERE kind = ? AND key = ?")
    .get(kind, key) as StoredCommandReceipt | undefined;
  return row ?? null;
}

/** `apply`'s rows and its receipt commit in one transaction; a stored receipt returns its result without running `apply`. */
export function withCommandReceipt(
  kind: string,
  key: string,
  apply: () => string,
  at: number,
): { result: string; replayed: boolean } {
  return transaction((database) => {
    const existing = preparedOn(database, "SELECT result FROM command_receipts WHERE kind = ? AND key = ?")
      .get(kind, key) as { result: string } | undefined;
    if (existing) return { result: existing.result, replayed: true };
    const result = apply();
    preparedOn(database, "INSERT INTO command_receipts(kind, key, at, result) VALUES (?, ?, ?, ?)")
      .run(kind, key, at, result);
    return { result, replayed: false };
  });
}

const NOTIFICATION_LOG_LIMIT = 500;

const rowToNotificationLogEntry = (row: {
  id: string; at: number; kind: string; bot_id: string; bot_name: string; thread_id: string;
  group_id: string | null; title: string; body: string; avatar_url: string | null; read: number; for_person: string | null;
}): NotificationLogEntry => ({
  id: row.id,
  at: row.at,
  kind: row.kind as NotificationLogEntry["kind"],
  botId: row.bot_id,
  botName: row.bot_name,
  threadId: row.thread_id,
  ...(row.group_id ? { groupId: row.group_id } : {}),
  title: row.title,
  body: row.body,
  ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
  ...(row.for_person ? { forPerson: row.for_person } : {}),
  read: row.read !== 0,
});

export function insertNotificationLog(entry: NotificationLogEntry): void {
  transaction((database) => {
    preparedOn(database,
      "INSERT INTO notification_log(id, at, kind, bot_id, bot_name, thread_id, group_id, title, body, avatar_url, for_person, read) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
    ).run(entry.id, entry.at, entry.kind, entry.botId, entry.botName, entry.threadId, entry.groupId ?? null, entry.title, entry.body, entry.avatarUrl ?? null, entry.forPerson ?? null);
    preparedOn(database,
      "DELETE FROM notification_log WHERE id NOT IN (SELECT id FROM notification_log ORDER BY at DESC, rowid DESC LIMIT ?)",
    ).run(NOTIFICATION_LOG_LIMIT);
  });
}

/** A failed write is logged and the entry still returned, so the live frame is never lost to a full disk. */
export function logNotification(notification: Notification): NotificationLogEntry {
  const entry: NotificationLogEntry = { ...notification, id: randomUUID(), at: Date.now(), read: false };
  try {
    insertNotificationLog(entry);
  } catch (error) {
    console.error("[notify] could not save the notification to the feed:", error);
  }
  return entry;
}

export function recentNotificationLog(limit = NOTIFICATION_LOG_LIMIT, reader?: string): NotificationLogEntry[] {
  const [read, kept] = reader === undefined ? ["read", ""] : ["(read = 1 OR EXISTS (SELECT 1 FROM json_each(coalesce(read_by, '[]')) WHERE value = ?1)) AS read", "WHERE NOT EXISTS (SELECT 1 FROM json_each(coalesce(cleared_by, '[]')) WHERE value = ?1)"];
  const rows = prepared(`SELECT id, at, kind, bot_id, bot_name, thread_id, group_id, title, body, avatar_url, for_person, ${read} FROM notification_log ${kept} ORDER BY at DESC, rowid DESC LIMIT ${reader === undefined ? "?1" : "?2"}`).all(...(reader === undefined ? [] : [reader]), limit) as Array<Parameters<typeof rowToNotificationLogEntry>[0]>;
  return rows.map(rowToNotificationLogEntry);
}
export function markNotificationLogRead(ids: readonly string[], reader?: string): void {
  if (reader === undefined) prepared("UPDATE notification_log SET read = 1 WHERE read = 0 AND id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
  else prepared("UPDATE notification_log SET read_by = json_insert(coalesce(read_by, '[]'), '$[#]', ?1) WHERE id IN (SELECT value FROM json_each(?2)) AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(read_by, '[]')) WHERE value = ?1)").run(reader, JSON.stringify(ids));
}
export function clearNotificationLog(ids: readonly string[], reader?: string): void { if (reader === undefined) prepared("DELETE FROM notification_log WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids)); else prepared("UPDATE notification_log SET cleared_by = json_insert(coalesce(cleared_by, '[]'), '$[#]', ?1) WHERE id IN (SELECT value FROM json_each(?2)) AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(cleared_by, '[]')) WHERE value = ?1)").run(reader, JSON.stringify(ids)); }
export function forgetNotificationReader(person: string): void { for (const column of ["read_by", "cleared_by"]) prepared(`UPDATE notification_log SET ${column} = (SELECT json_group_array(value) FROM json_each(${column}) WHERE value <> ?1) WHERE EXISTS (SELECT 1 FROM json_each(coalesce(${column}, '[]')) WHERE value = ?1)`).run(person); }

export function saveChatFollowup(followup: Omit<ChatFollowup, "status">, status: "pending" | "dispatching" = "pending"): void {
  writeFollowups((connection) => preparedOn(connection,
    "INSERT INTO chat_followups(id, kind, owner_id, thread_id, send_id, status, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(followup.id, followup.kind, followup.ownerId, followup.threadId, followup.payload.sendId ?? null, status, JSON.stringify(followup.payload)));
}

export function dispatchingBotFollowup(botId: string, threadId: string, sendId: string) {
  const row = prepared("SELECT id, payload FROM chat_followups WHERE kind = 'bot' AND owner_id = ? AND thread_id = ? AND send_id = ? AND status = 'dispatching'")
    .get(botId, threadId, sendId) as { id: string; payload: string } | undefined;
  return row && { id: row.id, payload: JSON.parse(row.payload) as FollowupPayload };
}

/** Cancellation tombstones remain so a retried sendId cannot resurrect a dispatch. */
export function settleChatFollowups(ids: string[], status: FollowupStatus | null): void {
  if (!ids.length) return;
  writeFollowups((connection) => {
    const statement = preparedOn(connection, status === null
      ? "DELETE FROM chat_followups WHERE id = ?"
      : status === "cancelled"
        ? "UPDATE chat_followups SET status = ?, payload = '{\"text\":\"\"}' WHERE id = ?"
        : "UPDATE chat_followups SET status = ? WHERE id = ?");
    for (const id of ids) {
      if (status === null) statement.run(id);
      else statement.run(status, id);
    }
  });
}

export function chatFollowups(kind?: ChatFollowup["kind"]): ChatFollowup[] {
  const rows = (kind
    ? prepared("SELECT * FROM chat_followups WHERE kind = ? ORDER BY rowid").all(kind)
    : prepared("SELECT * FROM chat_followups ORDER BY rowid").all()) as Array<{
      id: string; kind: ChatFollowup["kind"]; owner_id: string; thread_id: string; status: FollowupStatus; payload: string;
    }>;
  return rows.map((row) => ({ id: row.id, kind: row.kind, ownerId: row.owner_id, threadId: row.thread_id,
    status: row.status, payload: JSON.parse(row.payload) as FollowupPayload }));
}

export function cancelledChatFollowup(kind: ChatFollowup["kind"], ownerId: string, threadId: string, sendId: string): boolean {
  return Boolean(prepared(
    "SELECT 1 FROM chat_followups WHERE kind = ? AND owner_id = ? AND thread_id = ? AND send_id = ? AND status = 'cancelled'",
  ).get(kind, ownerId, threadId, sendId));
}

const rowToMessage = (row: { json: string }): Message => JSON.parse(row.json) as Message;

export interface ThreadRows {
  messages: Message[];
  activeLeafId: string | null;
}

export function readStoredActiveLeaf(threadId: string): string | null {
  return (prepared(ACTIVE_LEAF).get(threadId) as { active_leaf_id: string | null } | undefined)?.active_leaf_id ?? null;
}

export function readThread(threadId: string, legacyFile: string): ThreadRows {
  const rows = prepared("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid").all(threadId) as Array<{ json: string }>;
  if (rows.length) {
    return { messages: rows.map(rowToMessage), activeLeafId: readStoredActiveLeaf(threadId) };
  }
  return importLegacy(threadId, legacyFile);
}

export function readMessage(threadId: string, messageId: string): Message | null {
  const row = prepared("SELECT json FROM messages WHERE thread_id = ? AND id = ?").get(threadId, messageId);
  return row ? rowToMessage(row as { json: string }) : null;
}

export interface ThreadTailRows extends ThreadRows {
  hasMore?: boolean;
}

export function decodeMessagePage(rows: Array<{ json: string }>, limit: number): { messages: Message[]; hasMore: boolean } {
  const hasMore = rows.length > limit;
  if (hasMore) rows.length = limit;
  return { messages: rows.reverse().map(rowToMessage), hasMore };
}

export function readThreadTail(threadId: string, legacyFile: string, limit: number): ThreadTailRows {
  const rows = prepared("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?").all(threadId, limit + 1) as Array<{ json: string }>;
  if (!rows.length) return importLegacy(threadId, legacyFile);
  return { ...decodeMessagePage(rows, limit), activeLeafId: readStoredActiveLeaf(threadId) };
}

function importLegacy(threadId: string, legacyFile: string): ThreadRows {
  let messages: Message[] = [];
  let activeLeafId: string | null = null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(legacyFile, "utf8"));
  } catch {
    return { messages, activeLeafId };
  }
  if (Array.isArray(raw)) messages = raw as Message[];
  else if (raw && typeof raw === "object") {
    messages = ((raw as { messages?: Message[] }).messages ?? []) as Message[];
    activeLeafId = (raw as { activeLeafId?: string | null }).activeLeafId ?? null;
  }
  const insert = prepared(UPSERT_MESSAGE);
  db().exec("BEGIN");
  try {
    for (const message of messages) { const row = messageRow(threadId, message); insert.run(...row); attachmentNameIndex.written(threadId, message.id, row[6]); }
    setActiveLeaf(threadId, activeLeafId);
    db().exec("COMMIT");
  } catch (error) {
    attachmentNameIndex.reset();
    db().exec("ROLLBACK");
    throw error;
  }
  try {
    renameSync(legacyFile, `${legacyFile}.imported`);
    try {
      chmodSync(`${legacyFile}.imported`, 0o600);
    } catch {}
  } catch {}
  return { messages, activeLeafId };
}

export function insertMessage(threadId: string, message: Message): void {
  const row = messageRow(threadId, message); prepared(UPSERT_MESSAGE).run(...row); messageWritten(row[6]); attachmentNameIndex.written(threadId, message.id, row[6]);
}

/** `relinked`: adds `messages` to a conversation that has rows; each row it names changes only its parentId, and an id it already has fails the whole import. */
export function importThread(threadId: string, messages: Message[], activeLeafId: string | null, relinked?: ReadonlyArray<{ id: string; parentId: string | null }>): void {
  transaction((database) => {
    if (!relinked && (preparedOn(database, "SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1").get(threadId) ||
        preparedOn(database, "SELECT 1 FROM thread_state WHERE thread_id = ?").get(threadId))) {
      throw new Error("Cannot import over an existing conversation");
    }
    const insert = relinked && preparedOn(database, "INSERT INTO messages (thread_id, id, at, role, kind, text, json, search_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const message of messages) {
      if (insert) { const row = messageRow(threadId, message); insert.run(...row); messageWritten(row[6]); attachmentNameIndex.written(threadId, message.id, row[6]); }
      else insertMessage(threadId, message);
    }
    const link = preparedOn(database, "UPDATE messages SET json = json_set(json, '$.parentId', ?) WHERE thread_id = ? AND id = ?");
    for (const row of relinked ?? []) { link.run(row.parentId, threadId, row.id); messageWritten(JSON.stringify(row.parentId)); }
    setActiveLeaf(threadId, activeLeafId);
  });
}

export function appendMessage(threadId: string, message: Message): void {
  transaction(() => {
    insertMessage(threadId, message);
    setActiveLeaf(threadId, message.id);
  });
}

export function updateMessage(threadId: string, message: Message): void {
  const json = JSON.stringify(message);
  const text = message.text ?? null;
  const searchText = cjkSearchText(message.text);
  const { changes } = prepared(
    "UPDATE messages SET at = ?, role = ?, kind = ?, text = ?, json = ?, search_text = ? " +
    "WHERE thread_id = ? AND id = ? AND (at IS NOT ? OR role IS NOT ? OR kind IS NOT ? OR text IS NOT ? OR json IS NOT ? OR search_text IS NOT ?)",
  ).run(
    message.at, message.role, message.kind, text, json, searchText,
    threadId, message.id,
    message.at, message.role, message.kind, text, json, searchText,
  );
  if (changes > 0) {
    messageWritten(json);
    attachmentNameIndex.written(threadId, message.id, json);
  }
}

/** First-reply rescue rows that never settled or ended: at boot, every one of them belongs to a turn that is gone. */
export function openRescueMessages(): Array<{ threadId: string; message: Message }> { return openMessagesWhere("kind = 'activity' AND json_extract(json, '$.tool.rescue') IS NOT NULL AND json_extract(json, '$.tool.rescue.settled') IS NULL AND json_extract(json, '$.tool.rescue.over') IS NULL"); }
export const OPEN_SUBAGENT_MESSAGES_SQL = `SELECT thread_id, json FROM messages WHERE ${OPEN_SUBAGENT}`;
export function openSubagentMessages(): Array<{ threadId: string; message: Message }> {
  const rows = prepared(OPEN_SUBAGENT_MESSAGES_SQL).all() as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: JSON.parse(row.json) as Message }));
}

function openMessagesWhere(where: string): Array<{ threadId: string; message: Message }> {
  return (prepared(`SELECT thread_id, json FROM messages WHERE ${where}`).all() as Array<{ thread_id: string; json: string }>).map((row) => ({ threadId: row.thread_id, message: JSON.parse(row.json) as Message }));
}

const MULTI_EXECUTE_INPUT = "CASE WHEN json_extract(json, '$.tool.name') LIKE '%MULTI\\_EXECUTE%' ESCAPE '\\' THEN json_extract(json, '$.tool.input') END AS input";

/** One tool call or turn summary in a time window, with only the fields the Today page reads. JSON booleans read as 1 or 0. */
export interface WorkRow {
  threadId: string;
  id: string;
  at: number;
  kind: "activity" | "digest";
  name: string | null;
  ok: number | null;
  turnId: string | null;
  fromBotId: string | null;
  turnSucceeded: number | null;
  requestMessageId: string | null;
  digest: string | null;
  input: string | null;
}

export function workRows(since: number, until: number): WorkRow[] {
  return prepared(
    "SELECT thread_id AS threadId, id, at, kind, json_extract(json, '$.tool.name') AS name, json_extract(json, '$.tool.ok') AS ok, " +
    "json_extract(json, '$.turnId') AS turnId, json_extract(json, '$.from.botId') AS fromBotId, " +
    "json_extract(json, '$.turnSucceeded') AS turnSucceeded, json_extract(json, '$.requestMessageId') AS requestMessageId, " +
    "CASE WHEN kind = 'digest' THEN json_extract(json, '$.digest') END AS digest, " +
    `${MULTI_EXECUTE_INPUT} FROM messages INDEXED BY messages_work_at WHERE ${WORK_KINDS} AND kind <> 'options' AND at >= ? AND at <= ? ORDER BY at`,
  ).all(since, until) as unknown as WorkRow[];
}

/** What might still need the person since a time: open cards, failed tool calls, and the turns that settle them. JSON booleans read as 1 or 0. */
export interface AttentionRow {
  threadId: string;
  id: string;
  at: number;
  kind: "options" | "activity" | "digest";
  fromBotId: string | null;
  digestBotId: string | null;
  name: string | null;
  setup: number | null;
  place: string | null;
  nameCode: string | null;
  nameParams: string | null;
  output: string | null;
  input: string | null;
  card: string | null;
}


export function attentionRows(since: number): AttentionRow[] {
  const columns = attentionSelect(MULTI_EXECUTE_INPUT);
  return prepared(
    `${columns} FROM messages INDEXED BY messages_work_at WHERE ${WORK_KINDS} AND kind = 'options' AND at >= ? ` +
    "AND json_extract(json, '$.card.answered') IS NULL AND coalesce(json_extract(json, '$.card.dismissed'), 0) = 0 " +
    "AND coalesce(json_extract(json, '$.card.expired'), 0) = 0 AND json_extract(json, '$.helperIntro') IS NULL AND json_extract(json, '$.inbox') IS NULL " +
    `UNION ALL ${columns} FROM messages INDEXED BY messages_failed_at WHERE ${FAILED_CALL} AND at >= ? AND json_extract(json, '$.tool.ok') = 0 ` +
    `UNION ALL ${columns} FROM messages INDEXED BY messages_work_at WHERE ${WORK_KINDS} AND kind = 'digest' AND at >= ? ` +
    "AND json_extract(json, '$.turnSucceeded') = 1 ORDER BY at",
  ).all(since, since, since) as unknown as AttentionRow[];
}

/** Every card still open, oldest first, whenever it was asked. */
export function openCardRows(): Array<{ threadId: string; id: string; at: number; card: string | null; fromBotId: string | null; copyOf: string | null }> {
  return prepared(
    `SELECT thread_id AS threadId, id, at, json_extract(json, '$.card') AS card, json_extract(json, '$.from.botId') AS fromBotId, json_extract(json, '$.automation.copyOf') AS copyOf FROM messages INDEXED BY messages_work_at WHERE ${WORK_KINDS} AND kind = 'options' ` +
    "AND json_extract(json, '$.card.requestId') IS NOT NULL AND json_extract(json, '$.card.answered') IS NULL AND coalesce(json_extract(json, '$.card.dismissed'), 0) = 0 " +
    "AND coalesce(json_extract(json, '$.card.expired'), 0) = 0 AND json_extract(json, '$.helperIntro') IS NULL AND json_extract(json, '$.inbox') IS NULL ORDER BY at",
  ).all() as Array<{ threadId: string; id: string; at: number; card: string | null; fromBotId: string | null; copyOf: string | null }>;
}

/** The conversations with a card or a routine's question asked since `since` that has not been answered, oldest first;
 * the caller reads each one. */
export function threadsWithCardsSince(since: number): string[] {
  const rows = prepared(
    `SELECT DISTINCT thread_id AS threadId FROM messages INDEXED BY messages_cards_at WHERE ${CARD_KINDS} AND at >= ? ` +
    `UNION SELECT DISTINCT thread_id AS threadId FROM messages INDEXED BY messages_routine_asks WHERE ${ROUTINE_ASK} AND at >= ? ` +
    `UNION SELECT DISTINCT thread_id AS threadId FROM messages INDEXED BY messages_work_at WHERE ${WORK_KINDS} AND kind = 'options' AND at >= ? ` +
    "AND json_extract(json, '$.card.requestId') IS NOT NULL AND json_extract(json, '$.card.answered') IS NULL AND coalesce(json_extract(json, '$.card.dismissed'), 0) = 0",
  ).all(since, since, since) as Array<{ threadId: string }>;
  return rows.map((row) => row.threadId);
}

/** Successful tool calls after a time whose row mentions `word` (case-insensitive), newest last. */
export function successfulCallsMentioning(since: number, word: string): Array<{ at: number; name: string; input: string | null }> {
  return prepared(
    `SELECT at, json_extract(json, '$.tool.name') AS name, ${MULTI_EXECUTE_INPUT} FROM messages ` +
    `INDEXED BY messages_work_at WHERE ${WORK_KINDS} AND kind = 'activity' AND at > ? AND json LIKE ? ESCAPE '\\' ` +
    "AND json_extract(json, '$.tool.ok') = 1 ORDER BY at",
  ).all(since, `%${word.replace(/[\\%_]/g, "\\$&")}%`) as Array<{ at: number; name: string; input: string | null }>;
}

/** Who sent each request: the fields that tell a person's line from another bot's, the API's or a relay's. */
export function requestSenders(keys: ReadonlyArray<{ threadId: string; id: string }>): Map<string, { role: string; peer: number; via: string | null; relayed: number }> {
  const out = new Map<string, { role: string; peer: number; via: string | null; relayed: number }>();
  for (let i = 0; i < keys.length; i += 400) {
    const slice = keys.slice(i, i + 400);
    const rows = db().prepare(
      "SELECT thread_id, id, role, json_extract(json, '$.peerAsk') IS NOT NULL AS peer, json_extract(json, '$.via') AS via, " +
      `coalesce(json_extract(json, '$.relayed'), 0) AS relayed FROM messages WHERE (thread_id, id) IN (VALUES ${slice.map(() => "(?, ?)").join(", ")})`,
    ).all(...slice.flatMap((key) => [key.threadId, key.id])) as Array<{ thread_id: string; id: string; role: string; peer: number; via: string | null; relayed: number }>;
    for (const row of rows) out.set(`${row.thread_id}\u0000${row.id}`, { role: row.role, peer: row.peer, via: row.via, relayed: row.relayed });
  }
  return out;
}

export function setActiveLeaf(threadId: string, leafId: string | null): void {
  prepared("INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id").run(threadId, leafId);
}

/** Each conversation's newest stored row, by its row number, and how many rows it has: what Send to My Cloud compares with what it sent. */
export function threadHeads(): Map<string, { last: number; lastId: string; rows: number }> {
  const rows = prepared("SELECT m.thread_id AS threadId, m.rowid AS last, m.id AS lastId, h.rows AS rows FROM messages m " +
    "JOIN (SELECT thread_id, MAX(rowid) AS head, COUNT(*) AS rows FROM messages GROUP BY thread_id) h ON m.rowid = h.head").all() as Array<{ threadId: string; last: number; lastId: string; rows: number }>;
  return new Map(rows.map((row) => [row.threadId, { last: Number(row.last), lastId: row.lastId, rows: Number(row.rows) }]));
}

/** A conversation's rows numbered past `after`, oldest first, each with its stored size: `limit` of them, or all up to `through`. */
export function threadRowsFrom(threadId: string, after: number, upTo: { limit: number } | { through: number }): Array<{ at: number; bytes: number; message: Message }> {
  const rows = ("limit" in upTo
    ? prepared("SELECT rowid AS at, json FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid LIMIT ?").all(threadId, after, upTo.limit)
    : prepared("SELECT rowid AS at, json FROM messages WHERE thread_id = ? AND rowid > ? AND rowid <= ? ORDER BY rowid").all(threadId, after, upTo.through)) as Array<{ at: number; json: string }>;
  return rows.map((row) => ({ at: Number(row.at), bytes: Buffer.byteLength(row.json, "utf8"), message: rowToMessage(row) }));
}

/** Each of a conversation's stored rows by id, with its row number. */
export function threadRowNumbers(threadId: string): Map<string, number> {
  const rows = prepared("SELECT rowid AS at, id FROM messages WHERE thread_id = ?").all(threadId) as Array<{ at: number; id: string }>;
  return new Map(rows.map((row) => [row.id, Number(row.at)]));
}

/** The time on a conversation's last stored row, without reading the conversation. */
export function lastRowAt(threadId: string): number | undefined {
  const row = prepared("SELECT at FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1").get(threadId) as { at: number } | undefined;
  return row?.at;
}

export function latestMessageAts(threadIds: readonly string[], forOrdering = false): Map<string, number> {
  return forOrdering
    ? newestAts(threadIds, `AND ${ORDERING_ROW}`, ORDERING_AT, "INDEXED BY messages_thread_order")
    : newestAts(threadIds, "");
}

export function latestPersonLineAts(threadIds: readonly string[]): Map<string, number> {
  return newestAts(threadIds, "AND role = 'user' AND kind = 'text' AND json_extract(json, '$.sendId') IS NOT NULL " +
    "AND json_extract(json, '$.peerAsk') IS NULL AND json_extract(json, '$.relayed') IS NULL");
}

/** One MAX per thread, so SQLite reads the newest entry of an index on (thread_id, value) instead of every row. */
function newestAts(threadIds: readonly string[], where: string, at = "at", index = ""): Map<string, number> {
  const ids = [...new Set(threadIds.filter((id) => id.length > 0))];
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const rows = prepared(`SELECT value AS thread_id, (SELECT MAX(${at}) FROM messages ${index} WHERE thread_id = value ${where}) AS at FROM json_each(?)`)
    .all(JSON.stringify(ids)) as Array<{ thread_id: string; at: number | null }>;
  for (const row of rows) {
    if (typeof row.at === "number" && Number.isFinite(row.at)) out.set(row.thread_id, row.at);
  }
  return out;
}

export function deleteThread(threadId: string): void {
  deleteThreads([threadId]);
}

/** One transaction: every listed thread goes, or none does; `beforeCommit` throwing keeps them all. */
export function deleteThreads(threadIds: readonly string[], beforeCommit?: () => void): void {
  if (threadIds.length === 0 && !beforeCommit) return;
  writeFollowups((connection) => {
    const statements = [
      preparedOn(connection, "DELETE FROM chat_followups WHERE thread_id = ?"),
      preparedOn(connection, "DELETE FROM messages WHERE thread_id = ?"),
      preparedOn(connection, "DELETE FROM thread_state WHERE thread_id = ?"),
      preparedOn(connection, "DELETE FROM notification_log WHERE thread_id = ?"),
    ];
    for (const id of threadIds) for (const statement of statements) statement.run(id);
    beforeCommit?.();
  }); attachmentNameIndex.threadsDeleted(threadIds); // after the commit: a rolled-back batch's rows stay, and stay indexed
}

/** Option-card rows whose card names one of `tools`, oldest first; the caller judges each card itself. */
export function optionCardsForTools(tools: readonly string[]): Array<{ threadId: string; messageId: string }> {
  if (tools.length === 0) return [];
  const rows = db()
    .prepare(`SELECT thread_id, id FROM messages INDEXED BY messages_work_at WHERE ${WORK_KINDS} AND kind = 'options' AND json_extract(json, '$.card.tool') IN (${tools.map(() => "?").join(", ")}) ORDER BY rowid`)
    .all(...tools) as Array<{ thread_id: string; id: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, messageId: row.id }));
}

export function appDocRefs(): string[] {
  const rows = prepared("SELECT json_extract(json, '$.app.doc') AS doc FROM messages WHERE kind = 'app' UNION SELECT h.value FROM messages m, json_each(m.json, '$.app.history') h WHERE m.kind = 'app'").all() as Array<{ doc: unknown }>;
  return rows.flatMap((row) => (typeof row.doc === "string" && row.doc ? [row.doc] : []));
}

/** Pages shown with show_html `live`, newest first: the rows a server picks up again after a restart. Without INDEXED BY,
 * ORDER BY rowid makes SQLite (3.53, 3.54) read the whole table backwards instead of the app rows' index. */
export const LIVE_APP_ROWS_SQL = "SELECT thread_id AS threadId, id AS messageId FROM messages INDEXED BY messages_app WHERE kind = 'app' AND json_extract(json, '$.app.live') = 1 ORDER BY rowid DESC LIMIT ?";
export function liveAppRows(limit = 100): Array<{ threadId: string; messageId: string }> {
  return prepared(LIVE_APP_ROWS_SQL).all(limit) as Array<{ threadId: string; messageId: string }>;
}

export const attachmentNameIndex = createAttachmentNameIndex({ prepare: (sql) => prepared(sql) }); // threadsReferencing's stored upload names; exported so tests can count builds
/** Builds threadsReferencing's index of stored upload names, letting the server answer meanwhile; null once it is built. */ export const attachmentNamesReady = (): Promise<void> | null => attachmentNameIndex.ready();
export function threadsReferencing(fragment: string): string[] {
  if (!fragment) return []; if (STORED_UPLOAD_NAME.test(fragment)) return attachmentNameIndex.threadsFor(fragment);
  return (prepared("SELECT DISTINCT thread_id FROM messages WHERE instr(json, ?) > 0").all(fragment) as Array<{ thread_id: string }>).map((row) => row.thread_id);
}

export function searchMessages(query: string, limit = 40, threadId?: string): SearchHit[] {
  return searchMessagesInDatabase(db(), query, limit, threadId);
}

export function searchMessagesAsync(query: string, limit = 40, threadId?: string): Promise<SearchHit[]> {
  if (!query.trim()) return Promise.resolve([]);
  db(); // The owner initializes/migrates the schema before any read-only scan.
  searchWorker ??= new MessageSearchWorker(DB_FILE());
  return searchWorker.search(query, limit, threadId);
}

export interface RecallHit {
  threadId: string;
  messageId: string;
  at: number;
  role: string;
  kind?: "digest";
  snippet: string;
  from?: string;
  peer?: string;
}

function peerAuthor(peerName: string | null, text: string): string | null {
  return peerName ?? peerProvenanceAuthor(text);
}

const PEER_NOTE_HEAD_CHARS = 160;

const STOP_WORDS = new Set(
  "a an and are as at be by did do for from had has have how i in is it its of on or that the this to was we were what when where which who why with you your".split(" "),
);

/** Quote every token so FTS5 searches `AND`, `NOT`, `*`, `:` literally instead of parsing them. */
function ftsQuery(query: string, mode: SearchMode = "all"): string | null {
  const tokens = query
    .split(/\s+/)
    .map((token) => token.replace(/"/g, "").trim())
    .filter(Boolean);
  if (!tokens.length) return null;
  const content = tokens.filter((token) => !STOP_WORDS.has(token.toLowerCase()));
  if (mode === "any") {
    const terms = recallTerms(query).map(recallMatchTerm).filter(Boolean);
    return terms.length ? terms.join(" OR ") : null;
  }
  return (content.length ? content : tokens).map(ftsPhrase).join(" ");
}

/** FTS5's unicode61 tokenizer cannot tell "-10" from "10" or "c++" from "c", even quoted, so punctuation terms are skipped. */
export function recallMatchTerm(term: string): string | null {
  if (!/^[\p{L}\p{N}]+$/u.test(term)) return null;
  if (hasCjk(term)) return ftsPhrase(term);
  if (!/^\p{L}{4,}$/u.test(term)) return `"${term}"`;
  const stem = term.length > 4 && term.endsWith("s") && !term.endsWith("ss") ? term.slice(0, -1) : term;
  return `"${stem}"*`;
}

export type SearchMode = "all" | "any";

const RECALL_FILLER = new Set(
  "about again also any anything can could does don't know me my please remember remind should tell there they us would hi hello hey thanks thank ok okay yes yeah no i'm im i've i'll i'd you're quick just".split(" "),
);

const trimToken = (raw: string) => raw.replace(/"/g, "").replace(/^[\s.,;:!?()[\]{}'`“”‘’]+|[\s.,;:!?()[\]{}'`“”‘’]+$/g, "").toLowerCase();

/** A text's content words and CJK bigrams, in order and uncapped: what a message is searched by and a note is indexed by. */
export function recallWords(text: string): { words: string[]; bigrams: string[] } {
  const words = new Set<string>();
  const bigrams = new Set<string>();
  for (const raw of text.split(/[\s、。！？；：，（）【】《》〈〉「」『』]+|(?<=\p{L})[/,;:.—–-]+(?=\p{L})/u)) {
    const parts = hasCjk(raw) ? cjkTokenParts(raw.toLowerCase()) : { other: [raw], bigrams: [] };
    for (const pair of parts.bigrams) bigrams.add(pair);
    for (const token of parts.other.map(trimToken)) {
      if (token.length < 2 && !/\d/.test(token)) continue;
      if (!/[\p{L}\p{N}]/u.test(token)) continue;
      if (STOP_WORDS.has(token) || RECALL_FILLER.has(token)) continue;
      words.add(token);
    }
  }
  return { words: [...words], bigrams: [...bigrams] };
}

/** Words first, then the CJK bigrams, each list capped on its own so a long Chinese message cannot crowd out the words. */
export const recallTerms = (query: string): string[] => ((parts) => [...parts.words.slice(0, 16), ...parts.bigrams.slice(0, 24)])(recallWords(query));

const SNIPPET_TOKENS = 48;

export function readMessageText(
  threadId: string,
  messageId: string,
): { threadId: string; messageId: string; at: number; role: string; text: string; from?: string; peer?: string } | null {
  const row = prepared(
      "SELECT at, role, text, json_extract(json, '$.from.name') AS from_name, " +
        "json_extract(json, '$.peerAsk.name') AS peer_name FROM messages " +
        "WHERE thread_id = ? AND id = ? AND kind IN ('text', 'digest') AND text IS NOT NULL",
    )
    .get(threadId, messageId) as
    | { at: number; role: string; text: string; from_name: string | null; peer_name: string | null }
    | undefined;
  if (!row) return null;
  const peer = peerAuthor(row.peer_name, row.text);
  return {
    threadId,
    messageId,
    at: row.at,
    role: row.role,
    text: row.text,
    ...(row.from_name ? { from: row.from_name } : {}),
    ...(peer ? { peer } : {}),
  };
}

export interface RecallRange {
  since?: number;
  until?: number;
}

function rangeClause(range: RecallRange | undefined, column: string): { sql: string; params: number[] } {
  const parts: string[] = [];
  const params: number[] = [];
  if (range?.since !== undefined) {
    parts.push(`${column} >= ?`);
    params.push(range.since);
  }
  if (range?.until !== undefined) {
    parts.push(`${column} <= ?`);
    params.push(range.until);
  }
  return { sql: parts.map((part) => ` AND ${part}`).join(""), params };
}

export function recallMessages(query: string, threadIds: readonly string[], limit = 12, range?: RecallRange, mode: SearchMode = "all"): RecallHit[] {
  const match = ftsQuery(query, mode);
  if (!match || !threadIds.length) return [];
  const placeholders = threadIds.map(() => "?").join(", ");
  const window = rangeClause(range, "m.at");
  const rows = db()
    .prepare(
      "SELECT m.thread_id, m.id, m.at, m.role, m.kind, json_extract(m.json, '$.from.name') AS from_name, " +
        `json_extract(m.json, '$.peerAsk.name') AS peer_name, substr(m.text, 1, ${PEER_NOTE_HEAD_CHARS}) AS head, ` +
        `snippet(messages_fts, 0, '[', ']', '…', ${SNIPPET_TOKENS}) AS snippet ` +
        "FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid " +
        `WHERE messages_fts MATCH ? AND m.kind IN ('text', 'digest') AND m.thread_id IN (${placeholders})${window.sql} ` +
        "ORDER BY (m.kind = 'digest'), bm25(messages_fts), m.at DESC LIMIT ?",
    )
    .all(match, ...threadIds, ...window.params, limit) as Array<{
    thread_id: string;
    id: string;
    at: number;
    role: string;
    kind: string;
    from_name: string | null;
    peer_name: string | null;
    head: string;
    snippet: string;
  }>;
  return rows.map((row) => {
    const peer = peerAuthor(row.peer_name, row.head);
    return {
      threadId: row.thread_id,
      messageId: row.id,
      at: row.at,
      role: row.role,
      ...(row.kind === "digest" ? { kind: "digest" as const } : {}),
      snippet: withoutSearchMarks(row.snippet).replace(/\s+/g, " ").trim(),
      ...(row.from_name ? { from: row.from_name } : {}),
      ...(peer ? { peer } : {}),
    };
  });
}

const RECENT_HEAD_CHARS = 240;

export function recentMessages(threadIds: readonly string[], range: RecallRange, limit = 12): RecallHit[] {
  if (!threadIds.length) return [];
  const placeholders = threadIds.map(() => "?").join(", ");
  const window = rangeClause(range, "m.at");
  const rows = db()
    .prepare(
      "SELECT m.thread_id, m.id, m.at, m.role, json_extract(m.json, '$.from.name') AS from_name, " +
        `json_extract(m.json, '$.peerAsk.name') AS peer_name, substr(m.text, 1, ${Math.max(PEER_NOTE_HEAD_CHARS, RECENT_HEAD_CHARS)}) AS head ` +
        `FROM messages m WHERE m.kind = 'text' AND m.text IS NOT NULL AND m.thread_id IN (${placeholders})${window.sql} ` +
        "ORDER BY m.at DESC LIMIT ?",
    )
    .all(...threadIds, ...window.params, limit) as Array<{
    thread_id: string;
    id: string;
    at: number;
    role: string;
    from_name: string | null;
    peer_name: string | null;
    head: string;
  }>;
  return rows.map((row) => {
    const peer = peerAuthor(row.peer_name, row.head);
    const folded = row.head.replace(/\s+/g, " ").trim();
    return {
      threadId: row.thread_id,
      messageId: row.id,
      at: row.at,
      role: row.role,
      snippet: folded.length > RECENT_HEAD_CHARS ? `${folded.slice(0, RECENT_HEAD_CHARS)}…` : folded,
      ...(row.from_name ? { from: row.from_name } : {}),
      ...(peer ? { peer } : {}),
    };
  });
}

export interface ThreadLatest {
  threadId: string;
  messageId: string;
  at: number;
  head: string;
}

/** CROSS JOIN pins the order: the list, then a seek in each thread's bot text, then the primary key (thread_id, id). `id` alone has no index. */
export const LATEST_SAID_BY_BOT_SQL =
  "WITH latest(thread_id, id) AS MATERIALIZED (" +
  "SELECT j.value, (SELECT m2.id FROM messages m2 " +
  "WHERE m2.thread_id = j.value AND m2.kind = 'text' AND m2.role = 'bot' AND m2.text IS NOT NULL AND m2.at >= ? " +
  "AND (json_extract(m2.json, '$.from.botId') IS NULL OR json_extract(m2.json, '$.from.botId') = ?) " +
  "ORDER BY m2.at DESC, m2.rowid DESC LIMIT 1) FROM json_each(?) j) " +
  "SELECT m.thread_id, m.id, m.at, substr(m.text, 1, 400) AS head " +
  "FROM latest CROSS JOIN messages m ON m.thread_id = latest.thread_id AND m.id = latest.id " +
  "WHERE latest.id IS NOT NULL ORDER BY m.at DESC, m.rowid DESC LIMIT ?";

export function latestSaidByBot(threadIds: readonly string[], botId: string, since: number, limit = 20): ThreadLatest[] {
  if (!threadIds.length) return [];
  const rows = prepared(LATEST_SAID_BY_BOT_SQL)
    .all(since, botId, JSON.stringify([...new Set(threadIds)]), limit) as Array<{ thread_id: string; id: string; at: number; head: string }>;
  return rows.map((row) => ({
    threadId: row.thread_id,
    messageId: row.id,
    at: row.at,
    head: row.head.replace(/\s+/g, " ").trim(),
  }));
}

export interface MemoryFileStat {
  path: string;
  mtimeMs: number;
  bytes: number;
}

export function indexMemoryFile(botId: string, path: string, text: string, stat: { mtimeMs: number; bytes: number }): void {
  prepared(
      "INSERT INTO memory_files (bot_id, path, text, mtime_ms, bytes, search_text) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(bot_id, path) DO UPDATE SET text = excluded.text, mtime_ms = excluded.mtime_ms, bytes = excluded.bytes, " +
        "search_text = excluded.search_text",
    )
    .run(botId, path, text, Math.trunc(stat.mtimeMs), stat.bytes, cjkSearchText(text));
}

export function removeMemoryFile(botId: string, path: string): void {
  prepared("DELETE FROM memory_files WHERE bot_id = ? AND path = ?").run(botId, path);
}

export function deleteBotMemoryFiles(botId: string): void {
  prepared("DELETE FROM memory_files WHERE bot_id = ?").run(botId);
}

export function indexedMemoryFiles(botId: string): MemoryFileStat[] {
  const rows = prepared("SELECT path, mtime_ms, bytes FROM memory_files WHERE bot_id = ?")
    // SAFETY: the SELECT names exactly these three NOT NULL columns
    .all(botId) as Array<{ path: string; mtime_ms: number; bytes: number }>;
  return rows.map((row) => ({ path: row.path, mtimeMs: row.mtime_ms, bytes: row.bytes }));
}

export interface MemoryHit {
  file: string;
  snippet: string;
  at: number;
}

export function recallMemory(query: string, botId: string, limit = 12, mode: SearchMode = "all"): MemoryHit[] {
  const match = ftsQuery(query, mode);
  if (!match) return [];
  const rows = prepared(
      "SELECT f.path, f.mtime_ms, " +
        `snippet(memory_fts, 0, '[', ']', '…', ${SNIPPET_TOKENS}) AS snippet ` +
        "FROM memory_fts JOIN memory_files f ON f.rowid = memory_fts.rowid " +
        "WHERE memory_fts MATCH ? AND f.bot_id = ? " +
        (mode === "any" ? "AND f.path NOT IN ('MEMORY.md', 'memory/archive.md') AND f.path NOT LIKE 'memory/log/%' " : "") +
        "ORDER BY bm25(memory_fts), f.mtime_ms DESC LIMIT ?",
    )
    // SAFETY: the SELECT names exactly these three columns; snippet() is never null
    .all(match, botId, limit) as Array<{ path: string; mtime_ms: number; snippet: string }>;
  return rows.map((row) => ({ file: row.path, at: row.mtime_ms, snippet: withoutSearchMarks(row.snippet).replace(/\s+/g, " ").trim() }));
}

/** Await before maintenance replaces the database or shutdown releases its lease. */
export async function closeMessageSearch(): Promise<void> {
  const worker = searchWorker;
  searchWorker = null;
  if (worker) closingSearch = Promise.all([closingSearch, worker.close()]).then(() => {});
  await closingSearch;
}

export function closeMessageDb(): void {
  void closeMessageSearch();
  try {
    handle?.close();
  } catch {}
  handle = null;
  handlePath = null;
  statements = new Map();
}
if (process.env.VITEST !== undefined) (globalThis as { ombCloseMessageDb?: () => void }).ombCloseMessageDb = closeMessageDb;
